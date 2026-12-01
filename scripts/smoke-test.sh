#!/usr/bin/env bash
# Checks read "condition && pass || fail". SC2015 warns that the || branch
# could run after the && branch; it can't here: pass() always succeeds and
# fail() always exits.
# shellcheck disable=SC2015
# Smoke-test a built API image the way production runs it.
#
#   scripts/smoke-test.sh <image>          e.g. scripts/smoke-test.sh revelle-api:ci
#
# Boots a throwaway Postgres and the image (production mode, the same
# hardening as deploy/docker-compose.ghcr.yml: read-only root filesystem, no
# Linux capabilities, no privilege escalation), waits for the container's own
# HEALTHCHECK, then checks behaviour from the outside. Used by CI before an
# image may be pushed, and runnable on a laptop with Docker.
set -euo pipefail

IMAGE="${1:?usage: smoke-test.sh <image>}"
RUN_ID="smoke-$$-$RANDOM"
NET="$RUN_ID-net"
DB="$RUN_ID-db"
API="$RUN_ID-api"
MOCK="$RUN_ID-emailjs"
PORT="${SMOKE_PORT:-4010}"
BASE="http://127.0.0.1:$PORT"
SECRET="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
PG_IMAGE="${SMOKE_PG_IMAGE:-postgres:17-alpine}"

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    echo "---- api logs ----"; docker logs "$API" 2>&1 | tail -60 || true
  fi
  docker rm -f "$API" "$DB" "$MOCK" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  exit "$status"
}
trap cleanup EXIT

pass() { echo "  ✓ $1"; }
fail() { echo "  ✗ $1"; exit 1; }

docker network create "$NET" >/dev/null
docker run -d --name "$DB" --network "$NET" \
  -e POSTGRES_USER=revelle -e POSTGRES_PASSWORD=revelle -e POSTGRES_DB=revelle \
  "$PG_IMAGE" >/dev/null
for _ in $(seq 1 60); do
  docker exec "$DB" pg_isready -U revelle >/dev/null 2>&1 && break
  sleep 1
done

# Start the API the way production runs it; extra -e flags pass through.
start_api() {
  docker rm -f "$API" >/dev/null 2>&1 || true
  docker run -d --name "$API" --network "$NET" -p "127.0.0.1:$PORT:4000" \
    --read-only --tmpfs /tmp:size=64m --tmpfs /app/uploads:uid=1000,gid=1000 \
    --cap-drop ALL --security-opt no-new-privileges:true --pids-limit 200 --memory 640m \
    -e NODE_ENV=production -e LOG_LEVEL=warn \
    -e DATABASE_URL="postgresql://revelle:revelle@$DB:5432/revelle" \
    -e ADMIN_EMAIL=admin@smoke.test -e ADMIN_PASSWORD=smoke-test-password \
    -e ADMIN_JWT_SECRET="$SECRET$SECRET" \
    -e ORIGIN_SHARED_SECRET="$SECRET" \
    -e FRONTEND_URL=https://shop.example -e CORS_ORIGINS=https://shop.example \
    -e MAIL_DRIVER=console \
    "$@" "$IMAGE" >/dev/null
}

wait_healthy() {
  local state=starting
  for _ in $(seq 1 90); do
    state="$(docker inspect -f '{{.State.Health.Status}}' "$API" 2>/dev/null || echo starting)"
    [ "$state" = healthy ] && return 0
    [ "$(docker inspect -f '{{.State.Running}}' "$API")" = true ] || fail "container exited during start-up"
    sleep 1
  done
  fail "container never became healthy (last: $state)"
}

start_api
echo "Waiting for the container's HEALTHCHECK…"
wait_healthy
pass "container healthy (migrations ran against a fresh database)"

code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

[ "$(code "$BASE/api/health")" = 200 ] && pass "health check open" || fail "health check"
[ "$(code "$BASE/api/products")" = 403 ] && pass "direct access without the Worker's secret is refused" \
  || fail "origin lock: request without X-Origin-Auth was not refused"
[ "$(code -H "X-Origin-Auth: wrong" "$BASE/api/products")" = 403 ] && pass "a wrong origin secret is refused" \
  || fail "origin lock: wrong secret accepted"

body="$(curl -s -H "X-Origin-Auth: $SECRET" "$BASE/api/products")"
echo "$body" | grep -q '"products"' && pass "catalog served through the Worker path" || fail "catalog: $body"

headers="$(curl -s -D - -o /dev/null -H "X-Origin-Auth: $SECRET" "$BASE/api/products")"
echo "$headers" | grep -qi '^x-powered-by' && fail "X-Powered-By leaks the framework" || pass "no X-Powered-By"
for h in strict-transport-security x-content-type-options x-frame-options content-security-policy; do
  echo "$headers" | grep -qi "^$h:" && pass "header $h" || fail "missing header $h"
done

[ "$(code -X POST -H "X-Origin-Auth: $SECRET" -H 'Origin: https://evil.example' \
  -H 'Content-Type: application/json' -d '{"email":"a@b.co","password":"x"}' "$BASE/api/auth/login")" = 403 ] \
  && pass "cross-site login attempt refused (CSRF)" || fail "CSRF guard"
[ "$(code -X POST -H "X-Origin-Auth: $SECRET" -H 'Origin: https://shop.example' \
  -H 'Content-Type: application/json' -d '{"email":"a@b.co","password":"wrong-password"}' "$BASE/api/auth/login")" = 401 ] \
  && pass "same-site login reaches the handler" || fail "same-site login"
[ "$(code -X POST -H "X-Origin-Auth: $SECRET" -H 'Origin: https://shop.example' \
  -H 'Content-Type: application/json' -d '{}' "$BASE/api/checkout/session")" = 401 ] \
  && pass "checkout requires sign-in" || fail "checkout auth"

[ "$(docker exec "$API" id -u)" != 0 ] && pass "runs as a non-root user" || fail "runs as root"
docker exec "$API" sh -c 'touch /app/dist/x' 2>/dev/null && fail "root filesystem is writable" || pass "root filesystem read-only"
docker exec "$API" sh -c 'command -v npm' >/dev/null 2>&1 && fail "npm present in the runtime image" || pass "no package manager in the image"

# ── EmailJS (a stand-in EmailJS server on the Docker network: nothing is sent) ──
echo "Restarting with EmailJS mail…"
# Records every request; refuses mail addressed to fail@… like EmailJS does
# when the connected Gmail account rejects it.
docker run -d --name "$MOCK" --network "$NET" --read-only --cap-drop ALL --no-healthcheck "$IMAGE" node -e '
require("http").createServer((q, s) => {
  let d = "";
  q.on("data", (c) => (d += c));
  q.on("end", () => {
    console.log("EMAILJS " + q.method + " " + q.url + " " + d);
    const refuse = d.includes("fail@smoke.test");
    s.writeHead(refuse ? 412 : 200, { "Content-Type": "text/plain" })
      .end(refuse ? "Gmail_API: Invalid grant" : "OK");
  });
}).listen(8080);' >/dev/null
EMAILJS=(-e MAIL_DRIVER=emailjs -e EMAILJS_API_URL="http://$MOCK:8080"
  -e EMAILJS_SERVICE_ID=service_smoke -e EMAILJS_TEMPLATE_ID=template_smoke
  -e EMAILJS_PUBLIC_KEY=public_smoke -e EMAILJS_PRIVATE_KEY="private_smoke$SECRET"
  -e MAIL_REPLY_TO=hello@shop.example)
start_api "${EMAILJS[@]}"
wait_healthy
pass "boots with MAIL_DRIVER=emailjs"

site_post() { # $1 = path, $2 = JSON body
  curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE$1" -H "X-Origin-Auth: $SECRET" \
    -H 'Origin: https://shop.example' -H 'Content-Type: application/json' -d "$2"
}
emailjs_log() { docker logs "$MOCK" 2>&1; }
wait_for_mail() { # $1 = text the request must contain
  for _ in $(seq 1 20); do emailjs_log | grep -q "$1" && return 0; sleep 0.5; done
  return 1
}
health_mail() { curl -s "$BASE/api/health" | sed -n 's/.*"mail":"\([a-z]*\)".*/\1/p'; }

[ "$(site_post /api/auth/register '{"email":"shopper@smoke.test","password":"smoke-pass-123","name":"Amara Smoke"}')" = 201 ] \
  || [ "$(site_post /api/auth/login '{"email":"shopper@smoke.test","password":"smoke-pass-123"}')" = 200 ] \
  || fail "could not create the smoke-test shopper"
[ "$(site_post /api/auth/forgot-password '{"email":"shopper@smoke.test"}')" = 200 ] || fail "forgot-password"
wait_for_mail 'shopper@smoke.test' && pass "password-reset email handed to EmailJS" || fail "no EmailJS request was made"
req="$(emailjs_log | grep 'shopper@smoke.test' | head -1)"
echo "$req" | grep -q 'EMAILJS POST /api/v1.0/email/send' && pass "EmailJS send endpoint, POST" || fail "wrong EmailJS endpoint: $req"
echo "$req" | grep -q '"service_id":"service_smoke"' && echo "$req" | grep -q '"template_id":"template_smoke"' \
  && pass "service and template IDs sent" || fail "service/template IDs missing"
echo "$req" | grep -q '"user_id":"public_smoke"' && echo "$req" | grep -q "\"accessToken\":\"private_smoke$SECRET\"" \
  && pass "signed with the public + private key" || fail "EmailJS keys missing"
echo "$req" | grep -q '"reply_to":"hello@shop.example"' && pass "reply-to is the business inbox" || fail "reply-to missing"
echo "$req" | grep -q 'https://shop.example/reset-password?token=' && pass "email carries the reset link" || fail "reset link missing"
[ "$(health_mail)" = ok ] && pass "health check reports mail ok" || fail "health mail status: $(health_mail)"
docker logs "$API" 2>&1 | grep -q "private_smoke$SECRET" && fail "EmailJS private key leaked into the API logs" \
  || pass "EmailJS private key never logged"

[ "$(site_post /api/auth/register '{"email":"fail@smoke.test","password":"smoke-pass-123","name":"Refused Smoke"}')" = 201 ] \
  || fail "could not create the refused shopper"
[ "$(site_post /api/auth/forgot-password '{"email":"fail@smoke.test"}')" = 200 ] \
  && pass "an EmailJS refusal doesn't change the response (no account oracle)" || fail "refusal leaked into the response"
for _ in $(seq 1 20); do [ "$(health_mail)" = failing ] && break; sleep 0.5; done
[ "$(health_mail)" = failing ] && pass "an EmailJS refusal shows on the health check" || fail "refusal not reported: $(health_mail)"

echo "Restarting with EmailJS but no keys (must refuse to start)…"
start_api -e MAIL_DRIVER=emailjs
for _ in $(seq 1 30); do
  [ "$(docker inspect -f '{{.State.Running}}' "$API")" = false ] && break
  sleep 1
done
if [ "$(docker inspect -f '{{.State.Running}}' "$API")" = false ] \
  && docker logs "$API" 2>&1 | grep -q 'MAIL_DRIVER=emailjs requires'; then
  pass "EmailJS without its keys refuses to start"
else
  fail "EmailJS without keys started anyway"
fi

# ── Live-mode Stripe configuration (fake keys: nothing reaches Stripe) ──
echo "Restarting with live-mode Stripe settings…"
WHSEC="whsec_smoke$SECRET"
start_api -e STRIPE_SECRET_KEY="rk_live_smoke$SECRET" -e STRIPE_WEBHOOK_SECRET="$WHSEC"
wait_healthy
pass "boots with a restricted live key (rk_live_) and a webhook secret"

webhook() { # $1 = payload, $2 = Stripe-Signature header
  curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/webhooks/stripe" \
    -H "X-Origin-Auth: $SECRET" -H 'Origin: https://hooks.stripe.example' \
    -H 'Content-Type: application/json' -H "Stripe-Signature: $2" --data-binary "$1"
}
EVENT='{"id":"evt_smoke_1","object":"event","type":"smoke.test","data":{"object":{}}}'
T="$(date +%s)"
SIG="$(printf '%s.%s' "$T" "$EVENT" | openssl dgst -sha256 -hmac "$WHSEC" | awk '{print $NF}')"
[ "$(webhook "$EVENT" "t=$T,v1=deadbeef")" = 400 ] && pass "webhook with a forged signature refused" || fail "forged webhook accepted"
[ "$(webhook "$EVENT" '')" = 400 ] && pass "webhook without a signature refused" || fail "unsigned webhook accepted"
[ "$(webhook "$EVENT" "t=$T,v1=$SIG")" = 200 ] && pass "correctly signed webhook accepted (CSRF guard doesn't block it)" \
  || fail "signed webhook refused"
[ "$(webhook "$EVENT" "t=$T,v1=$SIG")" = 200 ] && pass "replayed webhook acknowledged once (idempotent)" || fail "webhook replay"
TAMPERED='{"id":"evt_smoke_2","object":"event","type":"smoke.test","data":{"object":{"amount":1}}}'
[ "$(webhook "$TAMPERED" "t=$T,v1=$SIG")" = 400 ] && pass "payload altered after signing refused" || fail "tampered webhook accepted"
[ "$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/webhooks/stripe" -H "Stripe-Signature: t=$T,v1=$SIG" \
  -H 'Content-Type: application/json' --data-binary "$EVENT")" = 403 ] \
  && pass "webhook that bypasses Cloudflare refused (origin lock)" || fail "webhook origin lock"

echo "Restarting with a live key but no webhook secret (must refuse to start)…"
start_api -e STRIPE_SECRET_KEY="rk_live_smoke$SECRET"
for _ in $(seq 1 30); do
  [ "$(docker inspect -f '{{.State.Running}}' "$API")" = false ] && break
  sleep 1
done
if [ "$(docker inspect -f '{{.State.Running}}' "$API")" = false ] \
  && docker logs "$API" 2>&1 | grep -q 'requires STRIPE_WEBHOOK_SECRET'; then
  pass "live key without webhook secret refuses to start"
else
  fail "live key without webhook secret started anyway"
fi

echo "Smoke test passed: $IMAGE"
