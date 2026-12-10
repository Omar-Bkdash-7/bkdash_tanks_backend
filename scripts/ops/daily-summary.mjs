#!/usr/bin/env node
/**
 * scripts/ops/daily-summary.mjs — the owner's daily email (M6.4):
 * today's sales, overdue receivables and low stock.
 *
 * It reads the two databases that own those facts directly — the sales schema
 * for invoices and receivables, the inventory schema for balances against
 * `items.min_stock_level` — and sends one message through the same transport
 * the notification service uses. No gateway, no token: the Job's exit code is
 * the result (0 sent, 1 the mail or a query failed, 2 configuration missing).
 *
 * Environment:
 *   SALES_DATABASE_URL / INVENTORY_DATABASE_URL   the two databases
 *   OWNER_EMAIL      where the summary goes (bkdash-auth's BOOTSTRAP_ADMIN_EMAIL)
 *   BASE_CURRENCY    the currency the totals are reported in (default SYP)
 *
 * Email delivery follows the notification service: both
 * NOTIFICATION_SMTP_USER and NOTIFICATION_SMTP_PASSWORD select SMTP (Gmail
 * defaults); otherwise it sends to Mailpit. NOTIFICATION_SMTP_HOST/PORT/FROM
 * and NOTIFICATION_MAILPIT_HOST are optional overrides.
 */
import pg from 'pg';
import nodemailer from 'nodemailer';

function fail(code, message) {
  console.error(`daily-summary: ${message}`);
  process.exit(code);
}

const required = ['SALES_DATABASE_URL', 'INVENTORY_DATABASE_URL', 'OWNER_EMAIL'];
for (const name of required) {
  if (!process.env[name]) fail(2, `${name} is not set`);
}

const user = process.env.NOTIFICATION_SMTP_USER?.trim() || undefined;
const password = process.env.NOTIFICATION_SMTP_PASSWORD?.trim() || undefined;
const useSmtp = user !== undefined && password !== undefined;
if ((user === undefined) !== (password === undefined)) {
  console.warn(
    'daily-summary: NOTIFICATION_SMTP_USER and NOTIFICATION_SMTP_PASSWORD ' +
      'must be set together; using Mailpit',
  );
}

const secure = (process.env.NOTIFICATION_SMTP_SECURE ?? 'false').toLowerCase() === 'true';
const smtpHost = useSmtp
  ? process.env.NOTIFICATION_SMTP_HOST || 'smtp.gmail.com'
  : process.env.NOTIFICATION_MAILPIT_HOST || process.env.NOTIFICATION_SMTP_HOST || 'localhost';
const smtpPort = Number(process.env.NOTIFICATION_SMTP_PORT || (useSmtp ? 587 : 1025));
const smtpFrom = process.env.NOTIFICATION_SMTP_FROM || (useSmtp ? user : 'no-reply@bkdash.local');

const currency = process.env.BASE_CURRENCY || 'SYP';

function amount(value) {
  return `${Number(value).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${currency}`;
}

const sales = new pg.Client({
  connectionString: process.env.SALES_DATABASE_URL,
  application_name: 'bkdash-daily-summary',
});
const inventory = new pg.Client({
  connectionString: process.env.INVENTORY_DATABASE_URL,
  application_name: 'bkdash-daily-summary',
});

async function readSales() {
  const today = await sales.query(
    `SELECT count(*)::int AS invoices, coalesce(sum(total), 0) AS total
       FROM invoices
      WHERE invoice_date = CURRENT_DATE AND status = 'CONFIRMED'`,
  );
  const overdue = await sales.query(
    `SELECT count(*)::int AS invoices,
            coalesce(sum(total - paid_amount), 0) AS outstanding
       FROM invoices
      WHERE status = 'CONFIRMED'
        AND payment_status <> 'PAID'
        AND due_date IS NOT NULL
        AND due_date < CURRENT_DATE`,
  );
  return { today: today.rows[0], overdue: overdue.rows[0] };
}

async function readLowStock() {
  const { rows } = await inventory.query(
    `SELECT i.sku, i.name, b.on_hand, i.min_stock_level
       FROM stock_balances b
       JOIN items i ON i.id = b.item_id
      WHERE i.is_active
        AND i.min_stock_level IS NOT NULL
        AND b.on_hand < i.min_stock_level
      ORDER BY (i.min_stock_level - b.on_hand) DESC, i.name
      LIMIT 20`,
  );
  return rows;
}

function render(summary) {
  const lines = [
    `Sales today: ${summary.today.invoices} invoice(s), ${amount(summary.today.total)}`,
    `Overdue receivables: ${summary.overdue.invoices} invoice(s), ${amount(summary.overdue.outstanding)} outstanding`,
    `Low stock: ${summary.lowStock.length} item(s)`,
    ...summary.lowStock.map(
      (item) =>
        `  - ${item.sku} ${item.name}: ${item.on_hand} on hand, minimum ${item.min_stock_level}`,
    ),
  ];
  return lines.join('\n');
}

async function main() {
  await sales.connect();
  await inventory.connect();
  let summary;
  try {
    summary = {
      ...(await readSales()),
      lowStock: await readLowStock(),
    };
  } finally {
    await sales.end().catch(() => undefined);
    await inventory.end().catch(() => undefined);
  }

  const body = render(summary);
  const date = new Date().toISOString().slice(0, 10);
  const transport = nodemailer.createTransport({
    host: smtpHost,
    port: smtpPort,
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
    await transport.sendMail({
      from: smtpFrom,
      to: process.env.OWNER_EMAIL,
      subject: `Bkdash daily summary — ${date}`,
      text: body,
    });
  } finally {
    transport.close();
  }

  console.log(
    JSON.stringify({
      date,
      via: useSmtp ? 'smtp' : 'mailpit',
      host: smtpHost,
      to: process.env.OWNER_EMAIL,
      summary,
      body,
    }),
  );
}

main().catch((error) => {
  fail(1, error instanceof Error ? error.message : String(error));
});
