import { env } from '../config/env.js';
import { logger } from './logger.js';

/**
 * Outbound email. One entry point (sendMail) behind three drivers:
 *
 *  console — logs the full message; dev/test default, nothing leaves the box.
 *  resend  — Resend HTTPS API. First choice on Oracle Cloud: OCI blocks
 *            outbound SMTP port 25 by default, HTTPS is never blocked.
 *  smtp    — authenticated submission on 587/465 via nodemailer (those ports
 *            ARE open on OCI; only 25 is blocked). E.g. a Gmail app password.
 *
 * Failures are logged, never thrown to the caller's response — a mail outage
 * must not turn /auth/forgot-password into an account-existence oracle.
 */

/** An image the HTML references as `cid:<cid>`, fetched from `url`. */
export interface InlineImage {
  cid: string;
  url: string;
}

export interface Mail {
  to: string;
  subject: string;
  html: string;
  text: string;
  /**
   * Images to embed in the message. SMTP attaches them, so they show even
   * when `url` isn't reachable from the reader's mail client (a local site,
   * a blocked host). Other drivers fall back to linking `url` directly.
   */
  inline?: InlineImage[];
}

/** HTML with every cid: reference pointed at the image's public URL instead. */
function linkInline(mail: Mail): string {
  return (mail.inline ?? []).reduce((html, i) => html.replaceAll(`cid:${i.cid}`, i.url), mail.html);
}

/**
 * Fetches each inline image and re-encodes it as PNG (WebP isn't safe in
 * every mail client). An image that can't be fetched is linked by URL
 * instead, so one missing photo never stops the email.
 */
async function embedInline(mail: Mail): Promise<{
  html: string;
  attachments: { filename: string; content: Buffer; cid: string; contentType: string }[];
}> {
  const { default: sharp } = await import('sharp');
  let html = mail.html;
  const attachments: { filename: string; content: Buffer; cid: string; contentType: string }[] = [];
  await Promise.all(
    (mail.inline ?? []).map(async (img, n) => {
      try {
        const res = await fetch(img.url, { signal: AbortSignal.timeout(8000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const raw = Buffer.from(await res.arrayBuffer());
        const png = await sharp(raw)
          .resize(176, 176, { fit: 'contain', background: '#ffffff' })
          .flatten({ background: '#ffffff' })
          .png({ compressionLevel: 9 })
          .toBuffer();
        attachments.push({ filename: `image-${n + 1}.png`, content: png, cid: img.cid, contentType: 'image/png' });
      } catch (err) {
        logger.warn({ err: String(err), url: img.url }, 'inline email image unavailable — linking it instead');
        html = html.replaceAll(`cid:${img.cid}`, img.url);
      }
    }),
  );
  return { html, attachments };
}

/** Test hook: in NODE_ENV=test every mail is captured here instead of sent. */
export const mailOutboxForTest: Mail[] = [];

/** The EmailJS send request for one mail (exported for tests). */
export function emailjsPayload(mail: Mail) {
  return {
    service_id: env.EMAILJS_SERVICE_ID,
    template_id: env.EMAILJS_TEMPLATE_ID,
    user_id: env.EMAILJS_PUBLIC_KEY,
    accessToken: env.EMAILJS_PRIVATE_KEY,
    template_params: {
      to_email: mail.to,
      subject: mail.subject,
      html: linkInline(mail),
      text: mail.text,
      reply_to: env.MAIL_REPLY_TO ?? '',
    },
  };
}

/** Test hook: when set, sendMail throws this instead of capturing the mail. */
export const mailFailureForTest: { error: Error | null } = { error: null };

/**
 * Whether the last real send (or the startup login check) worked. Exposed on
 * /api/health so a broken mail password is visible, not just in the logs.
 */
export type MailStatus = 'ok' | 'failing' | 'unchecked' | 'disabled';
let mailStatus: MailStatus = env.MAIL_DRIVER === 'console' ? 'disabled' : 'unchecked';
export const getMailStatus = (): MailStatus => mailStatus;

function smtpTransport() {
  return import('nodemailer').then(({ default: nodemailer }) =>
    nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE,
      auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
    }),
  );
}

/**
 * Logs in to the SMTP server at startup without sending anything, so a
 * rejected password shows up loudly at boot instead of at the first order.
 */
export async function verifyMailer(): Promise<MailStatus> {
  if (env.NODE_ENV === 'test' || env.MAIL_DRIVER !== 'smtp') return mailStatus;
  try {
    await (await smtpTransport()).verify();
    mailStatus = 'ok';
    logger.info(`mail: SMTP login OK as ${env.SMTP_USER}`);
  } catch (err) {
    mailStatus = 'failing';
    logger.error(
      { err },
      `mail: SMTP LOGIN FAILED as ${env.SMTP_USER} — order emails will wait in the outbox until SMTP_USER/SMTP_PASS are fixed`,
    );
  }
  return mailStatus;
}

export async function sendMail(mail: Mail): Promise<void> {
  try {
    if (env.NODE_ENV === 'test') {
      if (mailFailureForTest.error) throw mailFailureForTest.error;
      mailOutboxForTest.push(mail);
    } else {
      await deliverMail(mail);
    }
    if (mailStatus !== 'disabled') mailStatus = 'ok';
  } catch (err) {
    mailStatus = 'failing';
    throw err;
  }
}

/** Sends through the configured driver. Exported for tests (sendMail captures mail in tests). */
export async function deliverMail(mail: Mail): Promise<void> {
  switch (env.MAIL_DRIVER) {
    case 'resend': {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: env.MAIL_FROM,
          to: [mail.to],
          ...(env.MAIL_REPLY_TO ? { reply_to: env.MAIL_REPLY_TO } : {}),
          subject: mail.subject,
          html: linkInline(mail),
          text: mail.text,
        }),
      });
      if (!res.ok) {
        throw new Error(`resend responded ${res.status}: ${await res.text()}`);
      }
      logger.info(`mail sent via resend to ${mail.to}: ${mail.subject}`);
      return;
    }
    case 'emailjs': {
      // One EmailJS template renders every email: To = {{to_email}},
      // Subject = {{subject}}, Reply-To = {{reply_to}}, body = {{{html}}}.
      // EmailJS can't attach CID images, so images are linked by URL.
      const res = await fetch(`${env.EMAILJS_API_URL.replace(/\/+$/, '')}/api/v1.0/email/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify(emailjsPayload(mail)),
      });
      if (!res.ok) {
        throw new Error(`emailjs responded ${res.status}: ${(await res.text()).slice(0, 300)}`);
      }
      logger.info(`mail sent via emailjs to ${mail.to}: ${mail.subject}`);
      return;
    }
    case 'smtp': {
      const transport = await smtpTransport();
      const { html, attachments } = await embedInline(mail);
      await transport.sendMail({
        from: env.MAIL_FROM,
        to: mail.to,
        replyTo: env.MAIL_REPLY_TO,
        subject: mail.subject,
        html,
        text: mail.text,
        attachments,
      });
      logger.info(`mail sent via smtp to ${mail.to}: ${mail.subject}`);
      return;
    }
    case 'console':
    default:
      logger.info(
        { to: mail.to, subject: mail.subject, text: mail.text },
        'MAIL_DRIVER=console — email logged, not sent',
      );
  }
}
