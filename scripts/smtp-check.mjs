#!/usr/bin/env node
/**
 * scripts/smtp-check.mjs — send one test email through the configured SMTP
 * server, without booting the notification service or its database/broker.
 *
 *   node --env-file=.env scripts/smtp-check.mjs [recipient]
 *
 * The values are the same NOTIFICATION_SMTP_* variables the service reads
 * (M1.14). With no credentials it talks to Mailpit; with credentials it uses
 * SMTP AUTH and STARTTLS on port 587 (or implicit TLS on 465).
 */
import { createTransport } from 'nodemailer';

const host = process.env.NOTIFICATION_SMTP_HOST ?? 'localhost';
const port = Number(process.env.NOTIFICATION_SMTP_PORT ?? '1025');
const secure = (process.env.NOTIFICATION_SMTP_SECURE ?? 'false') === 'true';
const from = process.env.NOTIFICATION_SMTP_FROM ?? 'no-reply@bkdash.local';
const user = process.env.NOTIFICATION_SMTP_USER || undefined;
const password = process.env.NOTIFICATION_SMTP_PASSWORD || undefined;
const to = process.argv[2] ?? user;

if (user === undefined || password === undefined) {
  console.error(
    'SMTP AUTH is not configured: set NOTIFICATION_SMTP_USER and ' +
      'NOTIFICATION_SMTP_PASSWORD (a Gmail App Password for Gmail).',
  );
  process.exit(2);
}
if (to === undefined) {
  console.error('usage: node --env-file=.env scripts/smtp-check.mjs <recipient>');
  process.exit(2);
}

const transport = createTransport({
  host,
  port,
  secure,
  auth: { user, pass: password },
  ...(secure ? {} : { requireTLS: true }),
  tls: { rejectUnauthorized: true },
});

try {
  const info = await transport.sendMail({
    from,
    to,
    subject: 'Bkdash SMTP check',
    text: 'SMTP delivery from the Bkdash notification service works.',
    html: '<p>SMTP delivery from the Bkdash notification service works.</p>',
  });
  console.log(`sent ${info.messageId} to ${(info.accepted ?? []).join(', ')}`);
} finally {
  transport.close();
}
