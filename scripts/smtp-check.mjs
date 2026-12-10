#!/usr/bin/env node
/**
 * scripts/smtp-check.mjs — send one test email through the configured SMTP
 * transport, without booting the notification service or its database/broker.
 *
 *   node --env-file=.env scripts/smtp-check.mjs [recipient]
 *
 * The values are the same NOTIFICATION_SMTP_* variables the service reads
 * (M1.14). With both credentials it uses SMTP (Gmail defaults, or the
 * NOTIFICATION_SMTP_HOST/PORT/FROM overrides); with no credentials it uses
 * Mailpit, exactly like the service.
 */
import { createTransport } from 'nodemailer';

const user = process.env.NOTIFICATION_SMTP_USER?.trim() || undefined;
const password = process.env.NOTIFICATION_SMTP_PASSWORD?.trim() || undefined;
const useSmtp = user !== undefined && password !== undefined;
if ((user === undefined) !== (password === undefined)) {
  console.warn(
    'NOTIFICATION_SMTP_USER and NOTIFICATION_SMTP_PASSWORD must be set ' +
      'together; using Mailpit.',
  );
}

const secure = (process.env.NOTIFICATION_SMTP_SECURE ?? 'false').toLowerCase() === 'true';
const host = useSmtp
  ? process.env.NOTIFICATION_SMTP_HOST || 'smtp.gmail.com'
  : process.env.NOTIFICATION_MAILPIT_HOST || process.env.NOTIFICATION_SMTP_HOST || 'localhost';
const port = Number(process.env.NOTIFICATION_SMTP_PORT || (useSmtp ? 587 : 1025));
const from = process.env.NOTIFICATION_SMTP_FROM || (useSmtp ? user : 'no-reply@bkdash.local');
const to = process.argv[2] ?? user ?? 'owner@bkdash.local';

const transport = createTransport({
  host,
  port,
  secure,
  ...(useSmtp
    ? {
        auth: { user, pass: password },
        ...(secure ? {} : { requireTLS: true }),
      }
    : {}),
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
  console.log(
    `sent via ${useSmtp ? 'SMTP' : 'Mailpit'} (${host}:${port}) ` +
      `${info.messageId} to ${(info.accepted ?? []).join(', ')}`,
  );
} finally {
  transport.close();
}
