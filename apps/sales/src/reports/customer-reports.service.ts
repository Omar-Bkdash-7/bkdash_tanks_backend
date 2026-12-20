import type {
  ContractAgingBucket,
  SalesAgingMessage,
  SalesAgingResponse,
  SalesExposureCustomer,
  SalesExposureMessage,
  SalesExposureResponse,
  SalesOpenInvoiceRow,
  SalesStatementEntry,
  SalesStatementMessage,
  SalesStatementResponse,
} from '@bkdash/contracts';
import {
  decodeStatementCursor,
  encodeStatementCursor,
} from '@bkdash/contracts';
import { currencyOf, decimalOf, getMoneyConfiguration } from '@bkdash/money';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';

const DAY_MS = 24 * 60 * 60 * 1_000;

/** Default entries per statement page; the contract caps the limit at 500. */
const STATEMENT_DEFAULT_LIMIT = 200;

/** Rows read per keyset batch (CSV export and the aging scan). */
const BATCH_SIZE = 500;

function isoDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function businessDateOf(value: string): Date {
  return new Date(`${value}T00:00:00Z`);
}

function todayIso(): string {
  return isoDate(new Date());
}

function assertCurrency(currency: string): void {
  const config = getMoneyConfiguration();
  if (
    currency !== config.baseCurrency &&
    currency !== config.secondaryCurrency
  ) {
    throw new Error(`invalid_currency: ${currency}`);
  }
  currencyOf(currency);
}

function toEntry(row: {
  id: string;
  entryType: SalesStatementEntry['entryType'];
  amount: { toString(): string };
  fxRate: { toString(): string };
  baseAmount: { toString(): string };
  sourceType: string;
  sourceId: string | null;
  reversalOfId: string | null;
  businessDate: Date;
  occurredAt: Date;
  note: string | null;
}): SalesStatementEntry {
  return {
    entryId: row.id,
    entryType: row.entryType,
    amount: row.amount.toString(),
    fxRate: row.fxRate.toString(),
    baseAmount: row.baseAmount.toString(),
    sourceType: row.sourceType,
    sourceId: row.sourceId,
    reversalOfId: row.reversalOfId,
    businessDate: isoDate(row.businessDate),
    occurredAt: row.occurredAt.toISOString(),
    note: row.note,
  };
}

function bucketOf(daysOverdue: number): ContractAgingBucket {
  if (daysOverdue <= 0) return 'NOT_DUE';
  if (daysOverdue <= 30) return 'DUE_1_30';
  if (daysOverdue <= 60) return 'DUE_31_60';
  if (daysOverdue <= 90) return 'DUE_61_90';
  return 'DUE_90_PLUS';
}

/** One CSV field: quoted only when it has to be (RFC 4180). */
function csvField(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

interface StatementCursor {
  businessDate: Date;
  occurredAt: Date;
  id: string;
}

/** Rows strictly after the cursor in `(businessDate, occurredAt, id)` order. */
function statementAfter(cursor: StatementCursor): Prisma.CustomerLedgerEntryWhereInput {
  return {
    OR: [
      { businessDate: { gt: cursor.businessDate } },
      {
        businessDate: cursor.businessDate,
        occurredAt: { gt: cursor.occurredAt },
      },
      {
        businessDate: cursor.businessDate,
        occurredAt: cursor.occurredAt,
        id: { gt: cursor.id },
      },
    ],
  };
}

/** Rows up to and including the cursor: the balance carried into the next page. */
function statementUpTo(cursor: StatementCursor): Prisma.CustomerLedgerEntryWhereInput {
  return {
    OR: [
      { businessDate: { lt: cursor.businessDate } },
      {
        businessDate: cursor.businessDate,
        occurredAt: { lt: cursor.occurredAt },
      },
      {
        businessDate: cursor.businessDate,
        occurredAt: cursor.occurredAt,
        id: { lte: cursor.id },
      },
    ],
  };
}

const STATEMENT_ORDER: Prisma.CustomerLedgerEntryOrderByWithRelationInput[] = [
  { businessDate: 'asc' },
  { occurredAt: 'asc' },
  { id: 'asc' },
];

const AGING_INVOICE_SELECT = {
  id: true,
  invoiceNo: true,
  customerId: true,
  currency: true,
  invoiceDate: true,
  dueDate: true,
  total: true,
  paidAmount: true,
} as const satisfies Prisma.InvoiceSelect;

type AgingInvoice = Prisma.InvoiceGetPayload<{
  select: typeof AGING_INVOICE_SELECT;
}>;

/**
 * The statement as a spreadsheet, with a running balance so a row can be read
 * on its own: `businessDate,entryType,sourceType,sourceId,amount,currency,balance`.
 * The balance starts at the statement's opening balance and follows the same
 * order the entries are reported in. Rows are read in bounded keyset batches
 * and yielded as chunks, so the ledger is never loaded in one query.
 */
async function* statementCsvChunks(
  prisma: PrismaService,
  message: SalesStatementMessage,
  opening: ReturnType<typeof decimalOf>,
  window: Prisma.DateTimeFilter,
  startCursor: StatementCursor | null,
): AsyncGenerator<string> {
  yield 'businessDate,entryType,sourceType,sourceId,amount,currency,balance\n';
  let running = opening;
  let cursor = startCursor;
  for (;;) {
    const and: Prisma.CustomerLedgerEntryWhereInput[] = [];
    if (Object.keys(window).length > 0) and.push({ businessDate: window });
    if (cursor !== null) and.push(statementAfter(cursor));
    const rows = await prisma.customerLedgerEntry.findMany({
      where: {
        customerId: message.customerId,
        currency: message.currency,
        ...(and.length === 0 ? {} : { AND: and }),
      },
      orderBy: STATEMENT_ORDER,
      take: BATCH_SIZE,
      select: {
        id: true,
        entryType: true,
        amount: true,
        sourceType: true,
        sourceId: true,
        businessDate: true,
        occurredAt: true,
      },
    });
    if (rows.length === 0) return;
    let chunk = '';
    for (const row of rows) {
      running = running.plus(decimalOf(row.amount));
      chunk += `${[
        isoDate(row.businessDate),
        row.entryType,
        row.sourceType,
        row.sourceId ?? '',
        row.amount.toString(),
        message.currency,
        running.toString(),
      ]
        .map(csvField)
        .join(',')}\n`;
    }
    yield chunk;
    if (rows.length < BATCH_SIZE) return;
    const last = rows[rows.length - 1];
    if (last === undefined) return;
    cursor = {
      businessDate: last.businessDate,
      occurredAt: last.occurredAt,
      id: last.id,
    };
  }
}

/** Rows strictly after the aging cursor: dueDate (nulls last), invoiceDate, id. */
function invoiceAfter(cursor: {
  dueDate: Date | null;
  invoiceDate: Date;
  id: string;
}): Prisma.InvoiceWhereInput {
  const tieBreak: Prisma.InvoiceWhereInput[] = [
    { invoiceDate: { gt: cursor.invoiceDate } },
    { invoiceDate: cursor.invoiceDate, id: { gt: cursor.id } },
  ];
  if (cursor.dueDate === null) {
    return { dueDate: null, OR: tieBreak };
  }
  return {
    OR: [
      { dueDate: { gt: cursor.dueDate } },
      { dueDate: cursor.dueDate, OR: tieBreak },
      // Rows without a due date sort after every dated one.
      { dueDate: null },
    ],
  };
}

/**
 * The customer reports of M4.10 (08-sales.md `customer_ledger_entries`,
 * rules 1 and 7, flow 5 of 13-flows.md):
 *
 * - **statement** — one currency at a time, because the design never merges
 *   two balances into one number. The balance is the sum of `amount`
 *   (rule 7), so the entries before `from` are the opening balance and
 *   `opening + sum(window) = closing`. The CSV form is the same document;
 * - **aging** — what confirmed invoices still owe, bucketed by how late it is
 *   against the due date (the invoice date when there is none), with totals
 *   per currency and per bucket. `paidAmount` is the cache of the allocations
 *   (rule 8), so `outstanding = total - paidAmount`;
 * - **exposure** — the ledger's balances per customer, converted to base with
 *   one rate (`fxRate`, BASE per secondary unit) rather than each invoice's
 *   historical rate: this is today's risk, not a period report. `headroom` is
 *   what is left of `creditLimitBase`, and `null` means no limit at all
 *   (`0` means cash only, so any balance is over it).
 */
export class CustomerReportsService {
  constructor(private readonly prisma: PrismaService) {}

  async statement(
    message: SalesStatementMessage,
  ): Promise<SalesStatementResponse> {
    try {
      assertCurrency(message.currency);
    } catch {
      return { ok: false, reason: 'invalid_currency' };
    }

    const customer = await this.prisma.customer.findUnique({
      where: { id: message.customerId },
      select: { id: true, name: true },
    });
    if (customer === null) {
      return { ok: false, reason: 'customer_not_found' };
    }

    const from =
      message.from === undefined ? undefined : businessDateOf(message.from);
    const to = message.to === undefined ? undefined : businessDateOf(message.to);
    const window: Prisma.DateTimeFilter = {
      ...(from === undefined ? {} : { gte: from }),
      ...(to === undefined ? {} : { lte: to }),
    };

    const decodedCursor =
      message.cursor === undefined
        ? null
        : decodeStatementCursor(message.cursor);
    const cursor: StatementCursor | null =
      decodedCursor === null
        ? null
        : {
            businessDate: businessDateOf(decodedCursor.businessDate),
            occurredAt: new Date(decodedCursor.occurredAt),
            id: decodedCursor.id,
          };
    const limit = message.limit ?? STATEMENT_DEFAULT_LIMIT;

    const and: Prisma.CustomerLedgerEntryWhereInput[] = [];
    if (Object.keys(window).length > 0) and.push({ businessDate: window });
    if (cursor !== null) and.push(statementAfter(cursor));

    const rows = await this.prisma.customerLedgerEntry.findMany({
      where: {
        customerId: message.customerId,
        currency: message.currency,
        ...(and.length === 0 ? {} : { AND: and }),
      },
      orderBy: STATEMENT_ORDER,
      take: limit + 1,
    });
    const pageRows = rows.slice(0, limit);
    const lastRow = pageRows[pageRows.length - 1];
    const nextCursor =
      rows.length > limit && lastRow !== undefined
        ? encodeStatementCursor({
            businessDate: isoDate(lastRow.businessDate),
            occurredAt: lastRow.occurredAt.toISOString(),
            entryId: lastRow.id,
          })
        : null;

    let opening = decimalOf(0);
    if (cursor !== null) {
      const before = await this.prisma.customerLedgerEntry.aggregate({
        where: {
          customerId: message.customerId,
          currency: message.currency,
          ...statementUpTo(cursor),
        },
        _sum: { amount: true },
      });
      opening = decimalOf(before._sum.amount ?? 0);
    } else if (from !== undefined) {
      const before = await this.prisma.customerLedgerEntry.aggregate({
        where: {
          customerId: message.customerId,
          currency: message.currency,
          businessDate: { lt: from },
        },
        _sum: { amount: true },
      });
      opening = decimalOf(before._sum.amount ?? 0);
    }

    const entries = pageRows.map(toEntry);
    const closing = entries.reduce(
      (sum, entry) => sum.plus(decimalOf(entry.amount)),
      opening,
    );

    const statement: Extract<SalesStatementResponse, { ok: true }> = {
      ok: true,
      customerId: customer.id,
      customerName: customer.name,
      currency: message.currency,
      openingBalance: opening.toString(),
      entries,
      closingBalance: closing.toString(),
      format: message.format,
      csv: null,
      nextCursor,
    };
    if (message.format !== 'CSV') {
      return statement;
    }

    let csv = '';
    for await (const chunk of statementCsvChunks(
      this.prisma,
      message,
      opening,
      window,
      cursor,
    )) {
      csv += chunk;
    }
    return { ...statement, csv };
  }

  async aging(message: SalesAgingMessage): Promise<SalesAgingResponse> {
    const asOf = message.asOf ?? todayIso();
    const asOfDate = businessDateOf(asOf);

    const baseWhere: Prisma.InvoiceWhereInput = {
      status: 'CONFIRMED',
      paymentStatus: { not: 'PAID' },
      ...(message.customerId === undefined
        ? {}
        : { customerId: message.customerId }),
      ...(message.currency === undefined
        ? {}
        : { currency: message.currency }),
    };
    const rows: SalesOpenInvoiceRow[] = [];
    let invoiceCursor: {
      dueDate: Date | null;
      invoiceDate: Date;
      id: string;
    } | null = null;
    for (;;) {
      const invoices: AgingInvoice[] = await this.prisma.invoice.findMany({
        where:
          invoiceCursor === null
            ? baseWhere
            : { AND: [baseWhere, invoiceAfter(invoiceCursor)] },
        orderBy: [
          { dueDate: { sort: 'asc', nulls: 'last' } },
          { invoiceDate: 'asc' },
          { id: 'asc' },
        ],
        take: BATCH_SIZE,
        select: AGING_INVOICE_SELECT,
      });
      if (invoices.length === 0) break;
      for (const invoice of invoices) {
        const outstanding = decimalOf(invoice.total).minus(
          decimalOf(invoice.paidAmount),
        );
        if (!outstanding.gt(0)) {
          continue;
        }
        const due = invoice.dueDate ?? invoice.invoiceDate;
        const daysOverdue = Math.floor(
          (asOfDate.getTime() - due.getTime()) / DAY_MS,
        );
        rows.push({
          invoiceId: invoice.id,
          invoiceNo: invoice.invoiceNo,
          customerId: invoice.customerId,
          currency: invoice.currency,
          invoiceDate: isoDate(invoice.invoiceDate),
          dueDate: invoice.dueDate === null ? null : isoDate(invoice.dueDate),
          total: invoice.total.toString(),
          paidAmount: invoice.paidAmount.toString(),
          outstanding: outstanding.toString(),
          daysOverdue,
          bucket: bucketOf(daysOverdue),
        });
      }
      if (invoices.length < BATCH_SIZE) break;
      const last = invoices[invoices.length - 1];
      if (last === undefined) break;
      invoiceCursor = {
        dueDate: last.dueDate,
        invoiceDate: last.invoiceDate,
        id: last.id,
      };
    }

    const totals = new Map<string, ReturnType<typeof decimalOf>>();
    const buckets = new Map<ContractAgingBucket, ReturnType<typeof decimalOf>>();
    for (const row of rows) {
      const amount = decimalOf(row.outstanding);
      totals.set(
        row.currency,
        (totals.get(row.currency) ?? decimalOf(0)).plus(amount),
      );
      buckets.set(
        row.bucket,
        (buckets.get(row.bucket) ?? decimalOf(0)).plus(amount),
      );
    }

    return {
      ok: true,
      asOf,
      rows,
      totals: [...totals.entries()].map(([currency, outstanding]) => ({
        currency,
        outstanding: outstanding.toString(),
      })),
      buckets: [...buckets.entries()].map(([bucket, outstanding]) => ({
        bucket,
        outstanding: outstanding.toString(),
      })),
    };
  }

  async exposure(
    message: SalesExposureMessage,
  ): Promise<SalesExposureResponse> {
    const config = getMoneyConfiguration();
    let fxRate: ReturnType<typeof decimalOf> | null = null;
    if (message.fxRate !== undefined) {
      fxRate = decimalOf(message.fxRate);
      if (!fxRate.gt(0)) {
        return { ok: false, reason: 'invalid_fx_rate' };
      }
    }

    const groups = await this.prisma.customerLedgerEntry.groupBy({
      by: ['customerId', 'currency'],
      where:
        message.customerId === undefined
          ? {}
          : { customerId: message.customerId },
      _sum: { amount: true },
    });

    const balances = new Map<string, Map<string, ReturnType<typeof decimalOf>>>();
    for (const group of groups) {
      const byCurrency =
        balances.get(group.customerId) ??
        new Map<string, ReturnType<typeof decimalOf>>();
      byCurrency.set(group.currency, decimalOf(group._sum.amount ?? 0));
      balances.set(group.customerId, byCurrency);
    }

    let customerIds = [...balances.keys()];
    if (message.customerId !== undefined) {
      const customer = await this.prisma.customer.findUnique({
        where: { id: message.customerId },
        select: { id: true },
      });
      if (customer === null) {
        return { ok: false, reason: 'customer_not_found' };
      }
      // A customer with no ledger row still reports a zero exposure.
      customerIds = [customer.id];
    }

    const hasSecondary = [...balances.values()].some((byCurrency) =>
      [...byCurrency.keys()].some(
        (currency) => currency !== config.baseCurrency,
      ),
    );
    if (hasSecondary && fxRate === null) {
      return { ok: false, reason: 'missing_fx_rate' };
    }

    const customers = await this.prisma.customer.findMany({
      where: { id: { in: customerIds } },
      select: {
        id: true,
        code: true,
        name: true,
        creditLimitBase: true,
      },
      orderBy: [{ code: 'asc' }],
    });

    const rows: SalesExposureCustomer[] = [];
    let total = decimalOf(0);
    for (const customer of customers) {
      const byCurrency = balances.get(customer.id) ?? new Map();
      let exposure = decimalOf(0);
      for (const [currency, amount] of byCurrency) {
        if (currency === config.baseCurrency) {
          exposure = exposure.plus(amount);
        } else if (currency === config.secondaryCurrency) {
          exposure = exposure.plus(amount.times(fxRate ?? decimalOf(1)));
        } else {
          // A third currency cannot be valued at this report's rate; skipping
          // it would understate the risk, so the report refuses instead.
          return { ok: false, reason: 'invalid_fx_rate' };
        }
      }
      const limit =
        customer.creditLimitBase === null
          ? null
          : decimalOf(customer.creditLimitBase.toString());
      rows.push({
        customerId: customer.id,
        code: customer.code,
        name: customer.name,
        balances: [...byCurrency.entries()]
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([currency, amount]) => ({
            currency,
            amount: amount.toString(),
          })),
        exposureBase: exposure.toString(),
        creditLimitBase: limit === null ? null : limit.toString(),
        headroomBase: limit === null ? null : limit.minus(exposure).toString(),
        overLimit: limit === null ? false : exposure.gt(limit),
      });
      total = total.plus(exposure);
    }

    return {
      ok: true,
      fxRate: fxRate === null ? null : fxRate.toString(),
      customers: rows,
      totalExposureBase: total.toString(),
    };
  }
}
