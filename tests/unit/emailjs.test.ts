import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../../src/config/env.js';
import { deliverMail, emailjsPayload, getMailStatus, sendMail, mailFailureForTest } from '../../src/lib/mailer.js';

/**
 * The EmailJS driver against a stand-in EmailJS server on localhost: the
 * real HTTP request the API makes, with nothing sent to EmailJS itself.
 */
interface Received {
  method: string;
  url: string;
  contentType: string | undefined;
  body: ReturnType<typeof emailjsPayload>;
}
let server: Server;
const received: Received[] = [];
let reply: { status: number; body: string } = { status: 200, body: 'OK' };

const readBody = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data));
  });

const saved = { ...env };
const MAIL = {
  to: 'shopper@example.com',
  subject: 'Your Revelle order RB-1 is confirmed',
  html: '<img src="cid:logo@revelle"><p>Hi Amara</p>',
  text: 'Hi Amara',
  inline: [{ cid: 'logo@revelle', url: 'https://site.example/email/logo.png' }],
};

beforeAll(async () => {
  server = createServer(async (req, res) => {
    received.push({
      method: req.method ?? '',
      url: req.url ?? '',
      contentType: req.headers['content-type'],
      body: JSON.parse(await readBody(req)),
    });
    res.writeHead(reply.status, { 'Content-Type': 'text/plain' }).end(reply.body);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  Object.assign(env, {
    MAIL_DRIVER: 'emailjs',
    EMAILJS_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    EMAILJS_SERVICE_ID: 'service_test',
    EMAILJS_TEMPLATE_ID: 'template_test',
    EMAILJS_PUBLIC_KEY: 'public_test',
    EMAILJS_PRIVATE_KEY: 'private_test',
    MAIL_REPLY_TO: 'hello@revelle.test',
  });
});

afterAll(async () => {
  Object.assign(env, saved);
  await new Promise((r) => server.close(r));
});

beforeEach(() => {
  received.length = 0;
  reply = { status: 200, body: 'OK' };
});

describe('EmailJS driver', () => {
  it('posts one JSON request to the EmailJS send endpoint', async () => {
    await deliverMail(MAIL);
    expect(received).toHaveLength(1);
    expect(received[0]!.method).toBe('POST');
    expect(received[0]!.url).toBe('/api/v1.0/email/send');
    expect(received[0]!.contentType).toBe('application/json');
  });

  it('signs with the private key and fills the single pass-through template', async () => {
    await deliverMail(MAIL);
    const b = received[0]!.body;
    expect(b).toMatchObject({
      service_id: 'service_test',
      template_id: 'template_test',
      user_id: 'public_test',
      accessToken: 'private_test',
    });
    expect(b.template_params).toEqual({
      to_email: 'shopper@example.com',
      subject: 'Your Revelle order RB-1 is confirmed',
      // EmailJS can't attach images: cid: references become public URLs.
      html: '<img src="https://site.example/email/logo.png"><p>Hi Amara</p>',
      text: 'Hi Amara',
      reply_to: 'hello@revelle.test',
    });
  });

  it('an EmailJS refusal throws (so the outbox retries it) and keeps the reason', async () => {
    reply = { status: 412, body: 'Gmail_API: Request had insufficient authentication scopes.' };
    await expect(deliverMail(MAIL)).rejects.toThrow(/emailjs responded 412: Gmail_API/);
  });

  it('a bad key is reported, not swallowed', async () => {
    reply = { status: 403, body: 'The Private Key is invalid' };
    await expect(deliverMail(MAIL)).rejects.toThrow(/403: The Private Key is invalid/);
  });

  it('an unreachable EmailJS throws instead of hanging', async () => {
    const url = env.EMAILJS_API_URL;
    env.EMAILJS_API_URL = 'http://127.0.0.1:1';
    try {
      await expect(deliverMail(MAIL)).rejects.toThrow();
    } finally {
      env.EMAILJS_API_URL = url;
    }
  });

  it('no reply-to configured sends an empty one (template field stays valid)', async () => {
    const r = env.MAIL_REPLY_TO;
    env.MAIL_REPLY_TO = undefined;
    try {
      await deliverMail(MAIL);
      expect(received[0]!.body.template_params.reply_to).toBe('');
    } finally {
      env.MAIL_REPLY_TO = r;
    }
  });

  it('a failure marks mail as failing on the health check', async () => {
    mailFailureForTest.error = new Error('emailjs responded 412');
    try {
      await expect(sendMail(MAIL)).rejects.toThrow();
    } finally {
      mailFailureForTest.error = null;
    }
    expect(getMailStatus()).toBe('failing');
  });
});
