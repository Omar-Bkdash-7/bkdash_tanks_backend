import { z } from 'zod';
import { decodeCursor, encodeCursor } from './cursor.js';

/**
 * The finance RPCs of docs/tasks/m5.md M5.5 (`finance.accounts.*`,
 * `finance.categories.*`, `finance.expenses.*`) over docs/design/10-finance.md.
 * Same conventions as the hr and sales contracts: the message name IS the queue
 * name, payloads are plain validated objects, every schema is `.strict()`, and
 * a business refusal is `{ ok: false, reason }` rather than a transport error.
 *
 * Permissions: `finance:read` and `finance:write` are JWT claims the gateway
 * checks before a message is sent; finance has no users table, so the service
 * records the actor on the audit columns and decides nothing about
 * authorization itself.
 *
 * M5.6 adds exchange rates and transfers, M5.7 the ledger consumers; the tables
 * exist already (10-finance.md) but their RPCs do not.
 */

export const FINANCE_ACCOUNTS_CREATE_RPC = 'finance.accounts.create';
export const FINANCE_ACCOUNTS_UPDATE_RPC = 'finance.accounts.update';
export const FINANCE_ACCOUNTS_GET_RPC = 'finance.accounts.get';
export const FINANCE_ACCOUNTS_LIST_RPC = 'finance.accounts.list';

export const FINANCE_CATEGORIES_CREATE_RPC = 'finance.categories.create';
export const FINANCE_CATEGORIES_UPDATE_RPC = 'finance.categories.update';
export const FINANCE_CATEGORIES_LIST_RPC = 'finance.categories.list';

export const FINANCE_EXPENSES_CREATE_RPC = 'finance.expenses.create';
export const FINANCE_EXPENSES_VOID_RPC = 'finance.expenses.void';
export const FINANCE_EXPENSES_GET_RPC = 'finance.expenses.get';
export const FINANCE_EXPENSES_LIST_RPC = 'finance.expenses.list';

/** The caller, recorded as `createdBy`/`updatedBy` (02-conventions.md). */
const actorField = z.object({ userId: z.uuid() }).strict();

/** `financial_accounts.code`, `expense_categories.code`. */
const codeSchema = z
  .string()
  .trim()
  .min(1)
  .max(30)
  .regex(/^[A-Za-z0-9._-]+$/, 'must be letters, digits, dot, dash or underscore');

/** ISO 4217 as the design stores it: `CHAR(3)`. */
export const financeCurrencySchema = z
  .string()
  .trim()
  .regex(/^[A-Z]{3}$/, 'must be a three-letter ISO 4217 code');

/** dec(18,2) on the wire. */
const amountSchema = z
  .string()
  .trim()
  .regex(/^\d{1,16}(\.\d{1,2})?$/, 'must be an amount with at most two decimals');

/** dec(18,6) on the wire: exchange rates. */
const rateSchema = z
  .string()
  .trim()
  .regex(/^\d{1,12}(\.\d{1,6})?$/, 'must be a rate with at most six decimals');

const dateSchema = z.iso.date();

/** CASH or BANK (10-finance.md `financial_accounts.type`). */
export const accountTypeSchema = z.enum(['CASH', 'BANK']);

/** CONFIRMED, VOIDED: an expense is paid when recorded. */
export const expenseStatusSchema = z.enum(['CONFIRMED', 'VOIDED']);

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

/**
 * `balance` is computed, never stored: `openingBalance` + the sum of the
 * account's ledger entries (10-finance.md rule 1).
 */
export const financialAccountSnapshotSchema = z
  .object({
    accountId: z.uuid(),
    code: z.string(),
    name: z.string(),
    type: accountTypeSchema,
    currency: financeCurrencySchema,
    openingBalance: z.string(),
    openingDate: dateSchema,
    isDefault: z.boolean(),
    isActive: z.boolean(),
    balance: z.string(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .strict();

export type FinancialAccountSnapshot = z.infer<
  typeof financialAccountSnapshotSchema
>;

export const financeAccountCreateMessageSchema = z
  .object({
    code: codeSchema.max(20),
    name: z.string().trim().min(1).max(80),
    type: accountTypeSchema,
    currency: financeCurrencySchema,
    openingBalance: amountSchema.default('0'),
    openingDate: dateSchema,
    isDefault: z.boolean().default(false),
    actor: actorField,
  })
  .strict();

export type FinanceAccountCreateMessage = z.infer<
  typeof financeAccountCreateMessageSchema
>;

export function parseFinanceAccountCreateMessage(
  value: unknown,
): FinanceAccountCreateMessage {
  return financeAccountCreateMessageSchema.parse(value);
}

export const financeAccountCreateResponseSchema = z.union([
  z
    .object({ ok: z.literal(true), account: financialAccountSnapshotSchema })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      // `duplicate_code`: the code exists. `duplicate_default`: this currency
      // already got its default from a concurrent create — the code is fine,
      // and choosing a default is `accounts.update`.
      reason: z.enum(['duplicate_code', 'duplicate_default']),
    })
    .strict(),
]);

export type FinanceAccountCreateResponse = z.infer<
  typeof financeAccountCreateResponseSchema
>;

/**
 * Making an account the default clears the currency's previous default in the
 * same transaction, so the partial unique index is never merely hit.
 */
export const financeAccountUpdateMessageSchema = z
  .object({
    accountId: z.uuid(),
    name: z.string().trim().min(1).max(80).optional(),
    isDefault: z.boolean().optional(),
    isActive: z.boolean().optional(),
    actor: actorField,
  })
  .strict();

export type FinanceAccountUpdateMessage = z.infer<
  typeof financeAccountUpdateMessageSchema
>;

export function parseFinanceAccountUpdateMessage(
  value: unknown,
): FinanceAccountUpdateMessage {
  return financeAccountUpdateMessageSchema.parse(value);
}

export const financeAccountUpdateResponseSchema = z.union([
  z
    .object({ ok: z.literal(true), account: financialAccountSnapshotSchema })
    .strict(),
  z
    .object({ ok: z.literal(false), reason: z.enum(['not_found']) })
    .strict(),
]);

export type FinanceAccountUpdateResponse = z.infer<
  typeof financeAccountUpdateResponseSchema
>;

export const financeAccountGetMessageSchema = z
  .object({ accountId: z.uuid() })
  .strict();

export type FinanceAccountGetMessage = z.infer<
  typeof financeAccountGetMessageSchema
>;

export function parseFinanceAccountGetMessage(
  value: unknown,
): FinanceAccountGetMessage {
  return financeAccountGetMessageSchema.parse(value);
}

export const financeAccountGetResponseSchema = z.union([
  z
    .object({ ok: z.literal(true), account: financialAccountSnapshotSchema })
    .strict(),
  z
    .object({ ok: z.literal(false), reason: z.enum(['not_found']) })
    .strict(),
]);

export type FinanceAccountGetResponse = z.infer<
  typeof financeAccountGetResponseSchema
>;

export const financeAccountsListMessageSchema = z
  .object({
    currency: financeCurrencySchema.optional(),
    type: accountTypeSchema.optional(),
    isActive: z.boolean().optional(),
    limit: z.int().min(1).max(200).default(100),
    offset: z.int().min(0).default(0),
  })
  .strict();

export type FinanceAccountsListMessage = z.infer<
  typeof financeAccountsListMessageSchema
>;

export function parseFinanceAccountsListMessage(
  value: unknown,
): FinanceAccountsListMessage {
  return financeAccountsListMessageSchema.parse(value);
}

export const financeAccountsListResponseSchema = z
  .object({
    ok: z.literal(true),
    accounts: z.array(financialAccountSnapshotSchema),
    total: z.int().min(0),
    limit: z.int(),
    offset: z.int(),
  })
  .strict();

export type FinanceAccountsListResponse = z.infer<
  typeof financeAccountsListResponseSchema
>;

// ---------------------------------------------------------------------------
// Expense categories
// ---------------------------------------------------------------------------

export const expenseCategorySnapshotSchema = z
  .object({
    categoryId: z.uuid(),
    code: z.string(),
    name: z.string(),
    nameEn: z.string().nullable(),
    sortOrder: z.int(),
    isActive: z.boolean(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .strict();

export type ExpenseCategorySnapshot = z.infer<
  typeof expenseCategorySnapshotSchema
>;

export const expenseCategoryCreateMessageSchema = z
  .object({
    code: codeSchema,
    name: z.string().trim().min(1).max(80),
    nameEn: z.string().trim().min(1).max(80).optional(),
    sortOrder: z.int().min(0).max(10_000).default(0),
    actor: actorField,
  })
  .strict();

export type ExpenseCategoryCreateMessage = z.infer<
  typeof expenseCategoryCreateMessageSchema
>;

export function parseExpenseCategoryCreateMessage(
  value: unknown,
): ExpenseCategoryCreateMessage {
  return expenseCategoryCreateMessageSchema.parse(value);
}

export const expenseCategoryCreateResponseSchema = z.union([
  z
    .object({ ok: z.literal(true), category: expenseCategorySnapshotSchema })
    .strict(),
  z
    .object({ ok: z.literal(false), reason: z.enum(['duplicate_code']) })
    .strict(),
]);

export type ExpenseCategoryCreateResponse = z.infer<
  typeof expenseCategoryCreateResponseSchema
>;

export const expenseCategoryUpdateMessageSchema = z
  .object({
    categoryId: z.uuid(),
    name: z.string().trim().min(1).max(80).optional(),
    nameEn: z.string().trim().min(1).max(80).nullable().optional(),
    sortOrder: z.int().min(0).max(10_000).optional(),
    isActive: z.boolean().optional(),
    actor: actorField,
  })
  .strict();

export type ExpenseCategoryUpdateMessage = z.infer<
  typeof expenseCategoryUpdateMessageSchema
>;

export function parseExpenseCategoryUpdateMessage(
  value: unknown,
): ExpenseCategoryUpdateMessage {
  return expenseCategoryUpdateMessageSchema.parse(value);
}

export const expenseCategoryUpdateResponseSchema = z.union([
  z
    .object({ ok: z.literal(true), category: expenseCategorySnapshotSchema })
    .strict(),
  z
    .object({ ok: z.literal(false), reason: z.enum(['not_found']) })
    .strict(),
]);

export type ExpenseCategoryUpdateResponse = z.infer<
  typeof expenseCategoryUpdateResponseSchema
>;

export const expenseCategoriesListMessageSchema = z
  .object({
    isActive: z.boolean().optional(),
    limit: z.int().min(1).max(200).default(100),
    offset: z.int().min(0).default(0),
  })
  .strict();

export type ExpenseCategoriesListMessage = z.infer<
  typeof expenseCategoriesListMessageSchema
>;

export function parseExpenseCategoriesListMessage(
  value: unknown,
): ExpenseCategoriesListMessage {
  return expenseCategoriesListMessageSchema.parse(value);
}

export const expenseCategoriesListResponseSchema = z
  .object({
    ok: z.literal(true),
    categories: z.array(expenseCategorySnapshotSchema),
    total: z.int().min(0),
    limit: z.int(),
    offset: z.int(),
  })
  .strict();

export type ExpenseCategoriesListResponse = z.infer<
  typeof expenseCategoriesListResponseSchema
>;

// ---------------------------------------------------------------------------
// Expenses
// ---------------------------------------------------------------------------

export const expenseSnapshotSchema = z
  .object({
    expenseId: z.uuid(),
    docNo: z.string(),
    categoryId: z.uuid(),
    accountId: z.uuid(),
    description: z.string(),
    payee: z.string().nullable(),
    amount: z.string(),
    currency: financeCurrencySchema,
    fxRate: z.string(),
    amountBase: z.string(),
    expenseDate: dateSchema,
    reference: z.string().nullable(),
    equipmentId: z.uuid().nullable(),
    status: expenseStatusSchema,
    voidedAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
  })
  .strict();

export type ExpenseSnapshot = z.infer<typeof expenseSnapshotSchema>;

/**
 * `currency` is what the operator says the money is in; the service refuses it
 * when the account is in another one (`currency_mismatch`) — the ledger entry
 * has to be in the account's currency by construction.
 */
export const financeExpenseCreateMessageSchema = z
  .object({
    categoryId: z.uuid(),
    accountId: z.uuid(),
    description: z.string().trim().min(1).max(2_000),
    payee: z.string().trim().min(1).max(120).optional(),
    amount: amountSchema,
    currency: financeCurrencySchema,
    fxRate: rateSchema.default('1'),
    expenseDate: dateSchema,
    reference: z.string().trim().min(1).max(60).optional(),
    equipmentId: z.uuid().optional(),
    actor: actorField,
  })
  .strict();

export type FinanceExpenseCreateMessage = z.infer<
  typeof financeExpenseCreateMessageSchema
>;

export function parseFinanceExpenseCreateMessage(
  value: unknown,
): FinanceExpenseCreateMessage {
  return financeExpenseCreateMessageSchema.parse(value);
}

export const financeExpenseCreateResponseSchema = z.union([
  z.object({ ok: z.literal(true), expense: expenseSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'unknown_category',
        'unknown_account',
        'inactive_account',
        'currency_mismatch',
      ]),
    })
    .strict(),
]);

export type FinanceExpenseCreateResponse = z.infer<
  typeof financeExpenseCreateResponseSchema
>;

export const financeExpenseVoidMessageSchema = z
  .object({
    expenseId: z.uuid(),
    reason: z.string().trim().min(1).max(2_000),
    actor: actorField,
  })
  .strict();

export type FinanceExpenseVoidMessage = z.infer<
  typeof financeExpenseVoidMessageSchema
>;

export function parseFinanceExpenseVoidMessage(
  value: unknown,
): FinanceExpenseVoidMessage {
  return financeExpenseVoidMessageSchema.parse(value);
}

export const financeExpenseVoidResponseSchema = z.union([
  z.object({ ok: z.literal(true), expense: expenseSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'already_voided']),
    })
    .strict(),
]);

export type FinanceExpenseVoidResponse = z.infer<
  typeof financeExpenseVoidResponseSchema
>;

export const financeExpenseGetMessageSchema = z
  .object({ expenseId: z.uuid() })
  .strict();

export type FinanceExpenseGetMessage = z.infer<
  typeof financeExpenseGetMessageSchema
>;

export function parseFinanceExpenseGetMessage(
  value: unknown,
): FinanceExpenseGetMessage {
  return financeExpenseGetMessageSchema.parse(value);
}

export const financeExpenseGetResponseSchema = z.union([
  z.object({ ok: z.literal(true), expense: expenseSnapshotSchema }).strict(),
  z
    .object({ ok: z.literal(false), reason: z.enum(['not_found']) })
    .strict(),
]);

export type FinanceExpenseGetResponse = z.infer<
  typeof financeExpenseGetResponseSchema
>;

/** Explicit orderings of the expense list; the default is newest first. */
export const financeExpenseSortSchema = z.enum([
  'expenseDate_desc',
  'expenseDate_asc',
  'amount_desc',
  'amount_asc',
]);
export type FinanceExpenseSort = z.infer<typeof financeExpenseSortSchema>;

export type FinanceExpenseCursor =
  | {
      sort: 'expenseDate_desc' | 'expenseDate_asc';
      expenseDate: string;
      createdAt: string;
      id: string;
    }
  | { sort: 'amount_desc' | 'amount_asc'; amount: string; id: string };

const cursorAmountSchema = z.string().regex(/^\d{1,16}(\.\d{1,2})?$/);

/** Keyset cursor for the expense list, tagged with the ordering it came from. */
export function encodeExpenseCursor(
  row: Pick<ExpenseSnapshot, 'expenseId' | 'expenseDate' | 'createdAt' | 'amount'>,
  sort: FinanceExpenseSort,
): string {
  if (sort === 'amount_desc' || sort === 'amount_asc') {
    return encodeCursor([sort, row.amount, row.expenseId]);
  }
  return encodeCursor([sort, row.expenseDate, row.createdAt, row.expenseId]);
}

export function decodeExpenseCursor(
  cursor: string,
): FinanceExpenseCursor | null {
  const parts = decodeCursor(cursor);
  if (parts === null) return null;
  const sort = financeExpenseSortSchema.safeParse(parts[0]);
  if (!sort.success) return null;
  if (sort.data === 'amount_desc' || sort.data === 'amount_asc') {
    if (parts.length !== 3) return null;
    const [, amount, id] = parts;
    if (amount === undefined || !cursorAmountSchema.safeParse(amount).success) {
      return null;
    }
    if (id === undefined || !z.uuid().safeParse(id).success) return null;
    return { sort: sort.data, amount, id };
  }
  if (parts.length !== 4) return null;
  const [, expenseDate, createdAt, id] = parts;
  if (
    expenseDate === undefined ||
    !z.iso.date().safeParse(expenseDate).success ||
    createdAt === undefined ||
    id === undefined
  ) {
    return null;
  }
  const created = new Date(createdAt);
  if (Number.isNaN(created.getTime()) || created.toISOString() !== createdAt) {
    return null;
  }
  if (!z.uuid().safeParse(id).success) return null;
  return { sort: sort.data, expenseDate, createdAt, id };
}

export const financeExpensesListMessageSchema = z
  .object({
    categoryId: z.uuid().optional(),
    accountId: z.uuid().optional(),
    status: expenseStatusSchema.optional(),
    from: dateSchema.optional(),
    to: dateSchema.optional(),
    /** Explicit ordering; omitted = newest `expenseDate` first. */
    sort: financeExpenseSortSchema.optional(),
    limit: z.int().min(1).max(200).default(50),
    offset: z.int().min(0).default(0),
    /** Opaque keyset cursor from `nextCursor`; omitted = the first page. */
    cursor: z.string().min(1).optional(),
  })
  .strict()
  .refine(
    (message) =>
      message.cursor === undefined ||
      decodeExpenseCursor(message.cursor)?.sort ===
        (message.sort ?? 'expenseDate_desc'),
    { message: '`cursor` is not a value this route issued for this sort', path: ['cursor'] },
  )
  .refine((message) => message.cursor === undefined || message.offset === 0, {
    message: '`cursor` cannot be combined with `offset`',
    path: ['offset'],
  });

export type FinanceExpensesListMessage = z.infer<
  typeof financeExpensesListMessageSchema
>;

export function parseFinanceExpensesListMessage(
  value: unknown,
): FinanceExpensesListMessage {
  return financeExpensesListMessageSchema.parse(value);
}

export const financeExpensesListResponseSchema = z
  .object({
    ok: z.literal(true),
    expenses: z.array(expenseSnapshotSchema),
    total: z.int().min(0),
    limit: z.int(),
    offset: z.int(),
    /** Cursor for the next page, or null when this page is the last one. */
    nextCursor: z.string().nullable().optional(),
  })
  .strict();

export type FinanceExpensesListResponse = z.infer<
  typeof financeExpensesListResponseSchema
>;

// ---------------------------------------------------------------------------
// Exchange rates (M5.6)
// ---------------------------------------------------------------------------

export const FINANCE_EXCHANGE_RATES_SET_RPC = 'finance.exchange-rates.set';
export const FINANCE_EXCHANGE_RATES_CURRENT_RPC =
  'finance.exchange-rates.current';
export const FINANCE_EXCHANGE_RATES_HISTORY_RPC =
  'finance.exchange-rates.history';

/**
 * Base units per one unit of `currency` (10-finance.md `exchange_rates`). The
 * current rate is the latest row with `effectiveAt <= now`. The base currency
 * has no row: it is worth one of itself.
 */
export const exchangeRateSnapshotSchema = z
  .object({
    currency: financeCurrencySchema,
    rate: z.string(),
    effectiveAt: z.iso.datetime(),
  })
  .strict();

export type ExchangeRateSnapshot = z.infer<typeof exchangeRateSnapshotSchema>;

export const financeExchangeRateSetMessageSchema = z
  .object({
    currency: financeCurrencySchema,
    rate: rateSchema,
    /** Defaults to now: a rate entered on a screen applies from that moment. */
    effectiveAt: z.iso.datetime().optional(),
    actor: actorField,
  })
  .strict();

export type FinanceExchangeRateSetMessage = z.infer<
  typeof financeExchangeRateSetMessageSchema
>;

export function parseFinanceExchangeRateSetMessage(
  value: unknown,
): FinanceExchangeRateSetMessage {
  return financeExchangeRateSetMessageSchema.parse(value);
}

export const financeExchangeRateSetResponseSchema = z.union([
  z.object({ ok: z.literal(true), rate: exchangeRateSnapshotSchema }).strict(),
  z
    .object({ ok: z.literal(false), reason: z.enum(['base_currency']) })
    .strict(),
]);

export type FinanceExchangeRateSetResponse = z.infer<
  typeof financeExchangeRateSetResponseSchema
>;

export const financeExchangeRatesCurrentMessageSchema = z
  .object({ currency: financeCurrencySchema.optional() })
  .strict();

export type FinanceExchangeRatesCurrentMessage = z.infer<
  typeof financeExchangeRatesCurrentMessageSchema
>;

export function parseFinanceExchangeRatesCurrentMessage(
  value: unknown,
): FinanceExchangeRatesCurrentMessage {
  return financeExchangeRatesCurrentMessageSchema.parse(value);
}

/** `baseCurrency` rides along so the caller never has to guess what `1` is. */
export const financeExchangeRatesCurrentResponseSchema = z
  .object({
    ok: z.literal(true),
    baseCurrency: financeCurrencySchema,
    rates: z.array(exchangeRateSnapshotSchema),
  })
  .strict();

export type FinanceExchangeRatesCurrentResponse = z.infer<
  typeof financeExchangeRatesCurrentResponseSchema
>;

/**
 * A history row is a snapshot that can be paged from: `id` is the tie-breaker
 * when two rates share an `effectiveAt` (a correction entered in the same
 * second), which a timestamp alone cannot order.
 */
export const exchangeRateHistoryRowSchema = exchangeRateSnapshotSchema
  .extend({ id: z.uuid() })
  .strict();

export type ExchangeRateHistoryRow = z.infer<
  typeof exchangeRateHistoryRowSchema
>;

/**
 * Keyset cursor: `effectiveAt|id`, base64url. Opaque to the client by
 * contract — it carries the sort key, not an offset, so a rate inserted
 * between two pages cannot make a row appear twice or vanish.
 */
export function encodeRateCursor(row: ExchangeRateHistoryRow): string {
  return Buffer.from(`${row.effectiveAt}|${row.id}`, 'utf8').toString(
    'base64url',
  );
}

/** The cursor's parts, or `null` when it is not one this contract issued. */
export function decodeRateCursor(
  cursor: string,
): { effectiveAt: string; id: string } | null {
  let decoded: string;
  try {
    decoded = Buffer.from(cursor, 'base64url').toString('utf8');
  } catch {
    return null;
  }
  const separator = decoded.lastIndexOf('|');
  if (separator <= 0) return null;
  const effectiveAt = decoded.slice(0, separator);
  const id = decoded.slice(separator + 1);
  if (Number.isNaN(Date.parse(effectiveAt))) return null;
  if (!z.uuid().safeParse(id).success) return null;
  return { effectiveAt, id };
}

/**
 * Newest first. `from`/`to` bound `effectiveAt` inclusively, `currency`
 * narrows to one currency, and the page is capped at 200 like every other
 * list in the contract.
 */
export const financeExchangeRatesHistoryMessageSchema = z
  .object({
    currency: financeCurrencySchema.optional(),
    from: z.iso.datetime().optional(),
    to: z.iso.datetime().optional(),
    limit: z.int().min(1).max(200).default(50),
    cursor: z.string().min(1).optional(),
  })
  .strict()
  .refine(
    (message) =>
      message.from === undefined ||
      message.to === undefined ||
      Date.parse(message.from) <= Date.parse(message.to),
    { message: '`from` must not be after `to`', path: ['from'] },
  )
  .refine(
    (message) =>
      message.cursor === undefined || decodeRateCursor(message.cursor) !== null,
    { message: '`cursor` is not a value this route issued', path: ['cursor'] },
  );

export type FinanceExchangeRatesHistoryMessage = z.infer<
  typeof financeExchangeRatesHistoryMessageSchema
>;

export function parseFinanceExchangeRatesHistoryMessage(
  value: unknown,
): FinanceExchangeRatesHistoryMessage {
  return financeExchangeRatesHistoryMessageSchema.parse(value);
}

/** `nextCursor: null` means this was the last page. */
export const financeExchangeRatesHistoryResponseSchema = z
  .object({
    ok: z.literal(true),
    baseCurrency: financeCurrencySchema,
    rates: z.array(exchangeRateHistoryRowSchema),
    nextCursor: z.string().nullable(),
  })
  .strict();

export type FinanceExchangeRatesHistoryResponse = z.infer<
  typeof financeExchangeRatesHistoryResponseSchema
>;

// ---------------------------------------------------------------------------
// Transfers and currency exchange (M5.6)
// ---------------------------------------------------------------------------

export const FINANCE_TRANSFERS_CREATE_RPC = 'finance.transfers.create';
export const FINANCE_TRANSFERS_VOID_RPC = 'finance.transfers.void';
export const FINANCE_TRANSFERS_GET_RPC = 'finance.transfers.get';

export const transferStatusSchema = z.enum(['CONFIRMED', 'VOIDED']);

export const accountTransferSnapshotSchema = z
  .object({
    transferId: z.uuid(),
    docNo: z.string(),
    fromAccountId: z.uuid(),
    toAccountId: z.uuid(),
    fromCurrency: financeCurrencySchema,
    toCurrency: financeCurrencySchema,
    fromAmount: z.string(),
    toAmount: z.string(),
    fxRate: z.string(),
    transferDate: dateSchema,
    status: transferStatusSchema,
    note: z.string().nullable(),
    voidedAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
  })
  .strict();

export type AccountTransferSnapshot = z.infer<
  typeof accountTransferSnapshotSchema
>;

/**
 * The second amount is DERIVED, not trusted: between two currencies of which one
 * is the base, `toAmount = fromAmount × rate` when the source is the non-base
 * currency and `fromAmount ÷ rate` in the other direction. `fxRate` defaults to
 * the current official rate; a transfer in one currency needs none.
 */
export const financeTransferCreateMessageSchema = z
  .object({
    fromAccountId: z.uuid(),
    toAccountId: z.uuid(),
    fromAmount: amountSchema,
    /** BASE per one unit of the non-base currency; omitted ⇒ the current rate. */
    fxRate: rateSchema.optional(),
    transferDate: dateSchema,
    note: z.string().trim().min(1).max(2_000).optional(),
    actor: actorField,
  })
  .strict();

export type FinanceTransferCreateMessage = z.infer<
  typeof financeTransferCreateMessageSchema
>;

export function parseFinanceTransferCreateMessage(
  value: unknown,
): FinanceTransferCreateMessage {
  return financeTransferCreateMessageSchema.parse(value);
}

export const financeTransferCreateResponseSchema = z.union([
  z.object({ ok: z.literal(true), transfer: accountTransferSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'unknown_account',
        'inactive_account',
        'same_account',
        'unsupported_currency',
        'missing_rate',
      ]),
    })
    .strict(),
]);

export type FinanceTransferCreateResponse = z.infer<
  typeof financeTransferCreateResponseSchema
>;

export const financeTransferVoidMessageSchema = z
  .object({
    transferId: z.uuid(),
    reason: z.string().trim().min(1).max(2_000),
    actor: actorField,
  })
  .strict();

export type FinanceTransferVoidMessage = z.infer<
  typeof financeTransferVoidMessageSchema
>;

export function parseFinanceTransferVoidMessage(
  value: unknown,
): FinanceTransferVoidMessage {
  return financeTransferVoidMessageSchema.parse(value);
}

export const financeTransferVoidResponseSchema = z.union([
  z.object({ ok: z.literal(true), transfer: accountTransferSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'already_voided']),
    })
    .strict(),
]);

export type FinanceTransferVoidResponse = z.infer<
  typeof financeTransferVoidResponseSchema
>;

export const financeTransferGetMessageSchema = z
  .object({ transferId: z.uuid() })
  .strict();

export type FinanceTransferGetMessage = z.infer<
  typeof financeTransferGetMessageSchema
>;

export function parseFinanceTransferGetMessage(
  value: unknown,
): FinanceTransferGetMessage {
  return financeTransferGetMessageSchema.parse(value);
}

export const financeTransferGetResponseSchema = z.union([
  z.object({ ok: z.literal(true), transfer: accountTransferSnapshotSchema }).strict(),
  z.object({ ok: z.literal(false), reason: z.enum(['not_found']) }).strict(),
]);

export type FinanceTransferGetResponse = z.infer<
  typeof financeTransferGetResponseSchema
>;

export const FINANCE_TRANSFERS_LIST_RPC = 'finance.transfers.list';

/**
 * The transfers, newest first, one page (P0.6: the app had no way to list
 * them). The filters are the ones a ledger screen reads: the two accounts, the
 * status, and an inclusive `transferDate` range. `from` alone is an open start
 * and `to` alone an open end, so a screen can ask for "since the first of the
 * month" without inventing a second bound.
 */
/** Explicit orderings of the transfer list; the default is newest first. */
export const financeTransferSortSchema = z.enum([
  'transferDate_desc',
  'transferDate_asc',
  'amount_desc',
  'amount_asc',
]);
export type FinanceTransferSort = z.infer<typeof financeTransferSortSchema>;

export type FinanceTransferCursor =
  | {
      sort: 'transferDate_desc' | 'transferDate_asc';
      transferDate: string;
      docNo: string;
      id: string;
    }
  | { sort: 'amount_desc' | 'amount_asc'; amount: string; id: string };

export function encodeTransferCursor(
  row: Pick<
    AccountTransferSnapshot,
    'transferId' | 'transferDate' | 'docNo' | 'fromAmount'
  >,
  sort: FinanceTransferSort,
): string {
  if (sort === 'amount_desc' || sort === 'amount_asc') {
    return encodeCursor([sort, row.fromAmount, row.transferId]);
  }
  return encodeCursor([
    sort,
    row.transferDate,
    row.docNo,
    row.transferId,
  ]);
}

export function decodeTransferCursor(
  cursor: string,
): FinanceTransferCursor | null {
  const parts = decodeCursor(cursor);
  if (parts === null) return null;
  const sort = financeTransferSortSchema.safeParse(parts[0]);
  if (!sort.success) return null;
  if (sort.data === 'amount_desc' || sort.data === 'amount_asc') {
    if (parts.length !== 3) return null;
    const [, amount, id] = parts;
    if (amount === undefined || !cursorAmountSchema.safeParse(amount).success) {
      return null;
    }
    if (id === undefined || !z.uuid().safeParse(id).success) return null;
    return { sort: sort.data, amount, id };
  }
  if (parts.length !== 4) return null;
  const [, transferDate, docNo, id] = parts;
  if (
    transferDate === undefined ||
    !z.iso.date().safeParse(transferDate).success ||
    docNo === undefined ||
    docNo.length === 0 ||
    id === undefined
  ) {
    return null;
  }
  if (!z.uuid().safeParse(id).success) return null;
  return { sort: sort.data, transferDate, docNo, id };
}

export const financeTransfersListMessageSchema = z
  .object({
    fromAccountId: z.uuid().optional(),
    toAccountId: z.uuid().optional(),
    status: transferStatusSchema.optional(),
    from: dateSchema.optional(),
    to: dateSchema.optional(),
    /** Explicit ordering; omitted = newest `transferDate` first. */
    sort: financeTransferSortSchema.optional(),
    limit: z.int().min(1).max(200).default(50),
    offset: z.int().min(0).default(0),
    /** Opaque keyset cursor from `nextCursor`; omitted = the first page. */
    cursor: z.string().min(1).optional(),
  })
  .strict()
  .refine(
    (message) =>
      message.cursor === undefined ||
      decodeTransferCursor(message.cursor)?.sort ===
        (message.sort ?? 'transferDate_desc'),
    { message: '`cursor` is not a value this route issued for this sort', path: ['cursor'] },
  )
  .refine((message) => message.cursor === undefined || message.offset === 0, {
    message: '`cursor` cannot be combined with `offset`',
    path: ['offset'],
  });

export type FinanceTransfersListMessage = z.infer<
  typeof financeTransfersListMessageSchema
>;

export function parseFinanceTransfersListMessage(
  value: unknown,
): FinanceTransfersListMessage {
  return financeTransfersListMessageSchema.parse(value);
}

export const financeTransfersListResponseSchema = z
  .object({
    ok: z.literal(true),
    transfers: z.array(accountTransferSnapshotSchema),
    total: z.int().min(0),
    limit: z.int(),
    offset: z.int(),
    /** Cursor for the next page, or null when this page is the last one. */
    nextCursor: z.string().nullable().optional(),
  })
  .strict();

export type FinanceTransfersListResponse = z.infer<
  typeof financeTransfersListResponseSchema
>;

// ---------------------------------------------------------------------------
// Daily metrics (M5.8)
// ---------------------------------------------------------------------------

/**
 * Rebuilds the `daily_metrics` projection from its journal (10-finance.md), so a
 * projection can be checked — and repaired — against the facts it came from.
 * With no range it rebuilds everything.
 */
export const FINANCE_METRICS_REBUILD_RPC = 'finance.metrics.rebuild';

export const financeMetricsRebuildMessageSchema = z
  .object({
    dateFrom: dateSchema.optional(),
    dateTo: dateSchema.optional(),
  })
  .strict();

export type FinanceMetricsRebuildMessage = z.infer<
  typeof financeMetricsRebuildMessageSchema
>;

export function parseFinanceMetricsRebuildMessage(
  value: unknown,
): FinanceMetricsRebuildMessage {
  return financeMetricsRebuildMessageSchema.parse(value);
}

export const financeMetricsRebuildResponseSchema = z
  .object({ ok: z.literal(true), facts: z.int(), rows: z.int() })
  .strict();

export type FinanceMetricsRebuildResponse = z.infer<
  typeof financeMetricsRebuildResponseSchema
>;

// ---------------------------------------------------------------------------
// Reports (M5.9.1)
// ---------------------------------------------------------------------------

/**
 * The period reports of 10-finance.md rule 2: profit and loss, cash flow,
 * expenses by category and tank cost. Every one of them is computed from
 * `daily_metrics` and `ledger_entries` — the projections and the ledger are the
 * only sources, so a report never asks another service for a number.
 *
 * All money is a decimal string in the base currency unless the field says
 * otherwise; the gateway caches the answers for a few seconds.
 */
export const FINANCE_REPORTS_PROFIT_LOSS_RPC = 'finance.reports.profit-loss';
export const FINANCE_REPORTS_CASH_FLOW_RPC = 'finance.reports.cash-flow';
export const FINANCE_REPORTS_EXPENSES_RPC = 'finance.reports.expenses';
export const FINANCE_REPORTS_TANK_COST_RPC = 'finance.reports.tank-cost';

/** Inclusive business-date period; every report takes exactly this. */
export const financeReportPeriodMessageSchema = z
  .object({ from: dateSchema, to: dateSchema })
  .strict();

export type FinanceReportPeriodMessage = z.infer<
  typeof financeReportPeriodMessageSchema
>;

export function parseFinanceReportPeriodMessage(
  value: unknown,
): FinanceReportPeriodMessage {
  return financeReportPeriodMessageSchema.parse(value);
}

/** A signed amount with two decimals (10-finance.md's dec(18,2)). */
const reportAmountSchema = z
  .string()
  .regex(/^-?\d{1,16}(\.\d{1,2})?$/, 'must be an amount with at most two decimals');

/** A quantity (up to three decimals) or a unit cost (up to six). */
const reportQuantitySchema = z
  .string()
  .regex(/^-?\d{1,16}(\.\d{1,3})?$/, 'must be a quantity with at most three decimals');

const reportUnitCostSchema = z
  .string()
  .regex(/^-?\d{1,16}(\.\d{1,6})?$/, 'must be a cost with at most six decimals');

const reportPeriodFields = {
  from: z.string(),
  to: z.string(),
  baseCurrency: financeCurrencySchema,
};

/**
 * Gross profit = revenue - returns - cost of goods sold; net profit also
 * subtracts the period's expenses and wages (rule 3). `returns` is positive.
 */
export const financeProfitLossReportSchema = z
  .object({
    ok: z.literal(true),
    ...reportPeriodFields,
    revenue: reportAmountSchema,
    returns: reportAmountSchema,
    costOfGoodsSold: reportAmountSchema,
    grossProfit: reportAmountSchema,
    expenses: reportAmountSchema,
    wages: reportAmountSchema,
    netProfit: reportAmountSchema,
  })
  .strict();

export type FinanceProfitLossReport = z.infer<
  typeof financeProfitLossReportSchema
>;

/**
 * One row per account, in the account's currency: `inflow` and `outflow` are
 * the period's positive and negative sides, `closingBalance` is the opening
 * balance plus everything booked up to `to` (rule 1). `currencies` totals the
 * same flows per currency.
 */
export const financeCashFlowReportSchema = z
  .object({
    ok: z.literal(true),
    ...reportPeriodFields,
    accounts: z.array(
      z
        .object({
          accountId: z.uuid(),
          code: z.string(),
          name: z.string(),
          type: accountTypeSchema,
          currency: financeCurrencySchema,
          openingBalance: reportAmountSchema,
          inflow: reportAmountSchema,
          outflow: reportAmountSchema,
          net: reportAmountSchema,
          netBase: reportAmountSchema,
          closingBalance: reportAmountSchema,
        })
        .strict(),
    ),
    currencies: z.array(
      z
        .object({
          currency: financeCurrencySchema,
          inflow: reportAmountSchema,
          outflow: reportAmountSchema,
          net: reportAmountSchema,
        })
        .strict(),
    ),
    /** The period's net flow over every account, in the base currency. */
    netBase: reportAmountSchema,
  })
  .strict();

export type FinanceCashFlowReport = z.infer<
  typeof financeCashFlowReportSchema
>;

/** Expenses of the period per category code (the `expenses.total` dimension). */
export const financeExpenseReportSchema = z
  .object({
    ok: z.literal(true),
    ...reportPeriodFields,
    rows: z.array(
      z
        .object({
          code: z.string(),
          name: z.string(),
          /** Null when the category no longer exists: the code still sums. */
          categoryId: z.uuid().nullable(),
          amountBase: reportAmountSchema,
        })
        .strict(),
    ),
    totalBase: reportAmountSchema,
  })
  .strict();

export type FinanceExpenseReport = z.infer<typeof financeExpenseReportSchema>;

/**
 * Tank cost per produced item (M5.9.1): the costed value inventory put on the
 * run's outputs (materials at their average, plus the run's extra cost), plus
 * the period's fuel and wages distributed by the item's share of the units
 * produced. `unitCostBase` is `totalBase / goodUnits`.
 */
export const financeTankCostReportSchema = z
  .object({
    ok: z.literal(true),
    ...reportPeriodFields,
    rows: z.array(
      z
        .object({
          itemId: z.uuid(),
          goodUnits: reportQuantitySchema,
          materialsBase: reportAmountSchema,
          fuelBase: reportAmountSchema,
          wagesBase: reportAmountSchema,
          totalBase: reportAmountSchema,
          unitCostBase: reportUnitCostSchema,
        })
        .strict(),
    ),
    totals: z
      .object({
        goodUnits: reportQuantitySchema,
        materialsBase: reportAmountSchema,
        fuelBase: reportAmountSchema,
        wagesBase: reportAmountSchema,
        totalBase: reportAmountSchema,
      })
      .strict(),
  })
  .strict();

export type FinanceTankCostReport = z.infer<
  typeof financeTankCostReportSchema
>;
