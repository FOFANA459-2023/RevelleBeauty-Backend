import type { Pool } from 'pg';
import { logger } from './logger.js';
import { sendMail, type Mail } from './mailer.js';

/**
 * Durable email delivery. An email is stored first, sent right away, and
 * marked sent only when the mail server accepts it. If sending fails (a
 * rejected SMTP password, a Gmail outage) the row stays due and the retry
 * loop sends it later, so no customer silently misses an order email.
 *
 * A row being worked on is "leased": its next_attempt_at is pushed into the
 * future before sending, so the immediate send and the retry loop (or two
 * API instances) never deliver the same email twice.
 */

/** Retries back off 1, 2, 4 … minutes, capped at an hour; ~3 days in all. */
export const MAX_ATTEMPTS = 80;
const LEASE = "interval '10 minutes'";

export function backoffMinutes(attempts: number): number {
  return Math.min(60, 2 ** Math.max(0, attempts - 1));
}

interface OutboxRow {
  id: string;
  kind: string;
  mail: Mail;
  attempts: number;
}

export interface QueueOptions {
  kind: string;
  orderId?: string | null;
}

/** Store the email, then try to send it now. Never throws. */
export async function queueEmail(pool: Pool, mail: Mail, opts: QueueOptions): Promise<void> {
  let row: OutboxRow;
  try {
    const { rows } = await pool.query<OutboxRow>(
      `insert into email_outbox (order_id, kind, mail, next_attempt_at)
       values ($1, $2, $3, now() + ${LEASE})
       returning id, kind, mail, attempts`,
      [opts.orderId ?? null, opts.kind, JSON.stringify(mail)],
    );
    row = rows[0]!;
  } catch (err) {
    // Can't even store it: fall back to a direct, best-effort send.
    logger.error({ err, kind: opts.kind }, 'email outbox insert failed — sending directly');
    await sendMail(mail).catch((e) => logger.error({ err: e, kind: opts.kind }, 'email send failed'));
    return;
  }
  await deliver(pool, row);
}

async function deliver(pool: Pool, row: OutboxRow): Promise<boolean> {
  try {
    await sendMail(row.mail);
    await pool.query(
      `update email_outbox set sent_at = now(), attempts = attempts + 1, last_error = null where id = $1`,
      [row.id],
    );
    return true;
  } catch (err) {
    const attempts = row.attempts + 1;
    const message = err instanceof Error ? err.message : String(err);
    const giveUp = attempts >= MAX_ATTEMPTS;
    logger.error(
      { err, kind: row.kind, to: row.mail.to, attempts, outboxId: row.id },
      giveUp ? 'email failed for the last time — giving up' : 'email failed — will retry',
    );
    await pool
      .query(
        `update email_outbox
            set attempts = $2, last_error = $3,
                next_attempt_at = now() + make_interval(mins => $4)
          where id = $1`,
        [row.id, attempts, message.slice(0, 1000), backoffMinutes(attempts)],
      )
      .catch((e) => logger.error({ err: e, outboxId: row.id }, 'email outbox update failed'));
    return false;
  }
}

/** Send every due email (leasing them first). Returns how many went out. */
export async function processEmailOutbox(pool: Pool, batch = 20): Promise<number> {
  const { rows } = await pool.query<OutboxRow>(
    `update email_outbox o set next_attempt_at = now() + ${LEASE}
      where o.id in (
        select id from email_outbox
         where sent_at is null and next_attempt_at <= now() and attempts < $1
         order by created_at
         limit $2
         for update skip locked)
      returning o.id, o.kind, o.mail, o.attempts`,
    [MAX_ATTEMPTS, batch],
  );
  let sent = 0;
  for (const row of rows) if (await deliver(pool, row)) sent++;
  if (sent) logger.info(`email outbox: sent ${sent} waiting email(s)`);
  return sent;
}

/** Emails still waiting (or given up on) — for the health check. */
export async function unsentEmailCount(pool: Pool): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(
    `select count(*)::int as n from email_outbox where sent_at is null`,
  );
  return rows[0]?.n ?? 0;
}
