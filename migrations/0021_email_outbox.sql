-- Every order email is written here before it is sent, and marked sent only
-- once the mail server accepts it. A failed send (bad SMTP password, Gmail
-- outage) is retried with backoff instead of being lost: fix the credentials
-- and the waiting emails go out by themselves.
create table if not exists email_outbox (
  id              uuid primary key default gen_random_uuid(),
  order_id        uuid references orders(id) on delete cascade,
  kind            text not null,
  mail            jsonb not null,
  attempts        int not null default 0,
  last_error      text,
  next_attempt_at timestamptz not null default now(),
  sent_at         timestamptz,
  created_at      timestamptz not null default now()
);

create index if not exists email_outbox_due
  on email_outbox (next_attempt_at)
  where sent_at is null;
