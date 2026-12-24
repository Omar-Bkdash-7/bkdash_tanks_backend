// Bootstrap seed for the finance service (docs/tasks/m5.md M5.5): the expense
// categories every expense is recorded against, and ONE default cashbox per
// currency (10-finance.md — a payment without an explicit account books to the
// default of its currency, rule 4).
//
// Plain ESM over the `pg` driver, the same shape as the sales and inventory
// seeds (M2.1): the seed must run anywhere the service runs — dev shell,
// container entry, CI — without a TypeScript build or a TS runner, and the
// generated Prisma client is TypeScript a bare `node` cannot import (ADR-002).
//
// Idempotent by construction: `ON CONFLICT (code) DO NOTHING` leaves existing
// rows untouched, so running the seed twice does not rewrite a name or reset an
// opening balance an operator may have edited.
//
// Usage (the repo loop injects DATABASE_URL from FINANCE_DATABASE_URL):
//   npm run db:seed -- finance

import { randomUUID } from 'node:crypto';
import pg from 'pg';

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error(
    'seed: DATABASE_URL is required — run via `npm run db:seed -- finance`',
  );
  process.exit(1);
}

const BASE_CURRENCY = process.env.BASE_CURRENCY ?? 'SYP';
const SECONDARY_CURRENCY = process.env.SECONDARY_CURRENCY ?? 'USD';

// The everyday side costs of the workshop and the shop floor. Codes are stable
// because they become the `expenses.total` dimension of the reports (M5.8).
const CATEGORIES = [
  { code: 'RENT', name: 'إيجار', nameEn: 'Rent', sortOrder: 10 },
  { code: 'UTILITIES', name: 'كهرباء وماء', nameEn: 'Utilities', sortOrder: 20 },
  { code: 'FUEL', name: 'وقود', nameEn: 'Fuel', sortOrder: 30 },
  { code: 'MAINTENANCE', name: 'صيانة', nameEn: 'Maintenance', sortOrder: 40 },
  { code: 'TRANSPORT', name: 'نقل وشحن', nameEn: 'Transport', sortOrder: 50 },
  { code: 'SUPPLIES', name: 'مستلزمات', nameEn: 'Supplies', sortOrder: 60 },
  { code: 'CUSTOMS', name: 'جمارك', nameEn: 'Customs', sortOrder: 70 },
  { code: 'BANK_FEES', name: 'رسوم مصرفية', nameEn: 'Bank fees', sortOrder: 75 },
  { code: 'MARKETING', name: 'إعلان وتسويق', nameEn: 'Marketing and advertising', sortOrder: 80 },
  { code: 'INSURANCE', name: 'تأمين', nameEn: 'Insurance', sortOrder: 85 },
  { code: 'OTHER', name: 'مصاريف أخرى', nameEn: 'Other', sortOrder: 90 },
];

// One cashbox per currency, default, opening at zero: an opening balance is a
// business fact an operator enters, never something a seed invents.
const TODAY = new Date().toISOString().slice(0, 10);
const ACCOUNTS = [BASE_CURRENCY, SECONDARY_CURRENCY].map((currency) => ({
  code: `CASH-${currency}`,
  name: `Cashbox ${currency}`,
  type: 'CASH',
  currency,
  isDefault: true,
}));

const pool = new pg.Pool({ connectionString: DATABASE_URL });

try {
  for (const category of CATEGORIES) {
    await pool.query(
      `INSERT INTO expense_categories
         (id, code, name, name_en, sort_order, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, true, now(), now())
       ON CONFLICT (code) DO NOTHING`,
      [
        randomUUID(),
        category.code,
        category.name,
        category.nameEn,
        category.sortOrder,
      ],
    );
  }

  for (const account of ACCOUNTS) {
    await pool.query(
      `INSERT INTO financial_accounts
         (id, code, name, type, currency, opening_balance, opening_date,
          is_default, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, $4::"AccountType", $5, 0, $6::date, $7, true,
               now(), now())
       ON CONFLICT (code) DO NOTHING`,
      [
        randomUUID(),
        account.code,
        account.name,
        account.type,
        account.currency,
        TODAY,
        account.isDefault,
      ],
    );
  }

  console.log(
    `finance seed — ${CATEGORIES.length} categories and ${ACCOUNTS.length} default cashboxes ready`,
  );
} finally {
  await pool.end();
}
