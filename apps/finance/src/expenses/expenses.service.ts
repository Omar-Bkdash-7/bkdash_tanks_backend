import type {
  FinanceExpenseCreateMessage,
  FinanceExpenseCreateResponse,
  FinanceExpenseGetMessage,
  FinanceExpenseGetResponse,
  FinanceExpenseVoidMessage,
  FinanceExpenseVoidResponse,
  FinanceExpensesListMessage,
  FinanceExpensesListResponse,
  ExpenseSnapshot,
} from '@bkdash/contracts';
import { decodeExpenseCursor, encodeExpenseCursor } from '@bkdash/contracts';
import { formatDocNo, nextDocNo } from '@bkdash/common';
import { Decimal } from 'decimal.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { recordAudit } from '../audit/audit-trail.js';
import { dayText, dayValue } from '../accounts/accounts.service.js';
import {
  METRIC_KEYS,
  applyFacts,
  reverseFacts,
} from '../metrics/metrics.service.js';

/**
 * Side expenses (M5.5, `expenses` and `ledger_entries` of 10-finance.md).
 *
 * An expense is paid when it is recorded: the row and a NEGATIVE `EXPENSE`
 * ledger entry commit in the same transaction, so an account's computed balance
 * (rule 1) always accounts for every confirmed expense.
 *
 * Voiding does not edit or delete the entry — the ledger is append-only
 * (02-conventions.md). It writes the mirror entry, points at the original with
 * `reversalOfId`, and claims the expense with a conditional update
 * (`status = 'CONFIRMED'`) so a second void books nothing and answers
 * `already_voided`.
 *
 * `currency` must be the account's currency. That is the whole point of the
 * check: a ledger entry is signed in its account's currency, so an expense in
 * another one would silently mix units.
 */
export class ExpensesService {
  constructor(private readonly prisma: PrismaService) {}

  async create(
    message: FinanceExpenseCreateMessage,
  ): Promise<FinanceExpenseCreateResponse> {
    const [category, account] = await Promise.all([
      this.prisma.expenseCategory.findUnique({
        where: { id: message.categoryId },
        select: { id: true, isActive: true, code: true },
      }),
      this.prisma.financialAccount.findUnique({
        where: { id: message.accountId },
      }),
    ]);
    if (category === null) {
      return { ok: false, reason: 'unknown_category' };
    }
    if (category.isActive === false) {
      return { ok: false, reason: 'unknown_category' };
    }
    if (account === null) {
      return { ok: false, reason: 'unknown_account' };
    }
    if (!account.isActive) {
      return { ok: false, reason: 'inactive_account' };
    }
    if (account.currency !== message.currency) {
      return { ok: false, reason: 'currency_mismatch' };
    }

    const amount = new Decimal(message.amount);
    const fxRate = new Decimal(message.fxRate);
    const amountBase = amount
      .times(fxRate)
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const expenseDate = dayValue(message.expenseDate);
    const occurredAt = new Date();

    const row = await this.prisma.$transaction(async (tx) => {
      const docNo = formatDocNo(
        'EXP',
        expenseDate.getUTCFullYear(),
        await nextDocNo(tx, 'EXP', expenseDate.getUTCFullYear()),
      );

      const created = await tx.expense.create({
        data: {
          docNo,
          categoryId: category.id,
          accountId: account.id,
          description: message.description,
          payee: message.payee ?? null,
          amount: amount.toFixed(2),
          currency: message.currency,
          fxRate: fxRate.toFixed(6),
          amountBase: amountBase.toFixed(2),
          expenseDate,
          reference: message.reference ?? null,
          equipmentId: message.equipmentId ?? null,
          createdBy: message.actor.userId,
          updatedBy: message.actor.userId,
        },
      });

      await tx.ledgerEntry.create({
        data: {
          accountId: account.id,
          amount: amount.negated().toFixed(2),
          currency: created.currency,
          fxRate: created.fxRate.toString(),
          amountBase: amountBase.negated().toFixed(2),
          entryType: 'EXPENSE',
          sourceService: 'finance',
          sourceType: 'Expense',
          sourceId: created.id,
          idempotencyKey: `expense:${created.id}`,
          businessDate: expenseDate,
          occurredAt,
          description: message.description,
          createdBy: message.actor.userId,
        },
      });

      await applyFacts(tx, [
        {
          metricKey: METRIC_KEYS.expensesTotal,
          dimension: category.code,
          currency: created.currency,
          amount: amount.toFixed(2),
          amountBase: amountBase.toFixed(2),
          count: 1,
          businessDate: expenseDate,
          sourceService: 'finance',
          sourceType: 'Expense',
          sourceId: created.id,
        },
      ]);

      await recordAudit(tx, {
        entityType: 'Expense',
        entityId: created.id,
        action: 'CREATE',
        changes: {
          docNo: [null, created.docNo],
          amount: [null, created.amount.toString()],
          currency: [null, created.currency],
          accountId: [null, created.accountId],
        },
        actorId: message.actor.userId,
      });

      return created;
    });

    return { ok: true, expense: toSnapshot(row) };
  }

  async void(
    message: FinanceExpenseVoidMessage,
  ): Promise<FinanceExpenseVoidResponse> {
    const voidedAt = new Date();

    const outcome = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.expense.findUnique({
        where: { id: message.expenseId },
      });
      if (existing === null) {
        return { ok: false, reason: 'not_found' } as const;
      }

      // ONE conditional claim: a concurrent void of the same expense loses here
      // instead of booking the mirror entry twice.
      const claimed = await tx.expense.updateMany({
        where: { id: message.expenseId, status: 'CONFIRMED' },
        data: {
          status: 'VOIDED',
          voidedAt,
          voidedBy: message.actor.userId,
          voidReason: message.reason,
          updatedBy: message.actor.userId,
        },
      });
      if (claimed.count === 0) {
        return { ok: false, reason: 'already_voided' } as const;
      }

      const original = await tx.ledgerEntry.findUniqueOrThrow({
        where: { idempotencyKey: `expense:${existing.id}` },
      });

      await tx.ledgerEntry.create({
        data: {
          accountId: original.accountId,
          amount: new Decimal(original.amount.toString()).negated().toFixed(2),
          currency: original.currency,
          fxRate: original.fxRate.toString(),
          amountBase: new Decimal(original.amountBase.toString())
            .negated()
            .toFixed(2),
          entryType: 'EXPENSE',
          sourceService: 'finance',
          sourceType: 'Expense',
          sourceId: existing.id,
          reversalOfId: original.id,
          idempotencyKey: `expense-void:${existing.id}`,
          businessDate: original.businessDate,
          occurredAt: voidedAt,
          description: `Void of ${existing.docNo}: ${message.reason}`,
          createdBy: message.actor.userId,
        },
      });

      const updated = await tx.expense.findUniqueOrThrow({
        where: { id: existing.id },
      });

      await reverseFacts(tx, 'Expense', existing.id);

      await recordAudit(tx, {
        entityType: 'Expense',
        entityId: updated.id,
        action: 'UPDATE',
        changes: { status: [existing.status, updated.status] },
        actorId: message.actor.userId,
      });

      return { ok: true, row: updated } as const;
    });

    if (!outcome.ok) {
      return { ok: false, reason: outcome.reason };
    }
    return { ok: true, expense: toSnapshot(outcome.row) };
  }

  async get(
    message: FinanceExpenseGetMessage,
  ): Promise<FinanceExpenseGetResponse> {
    const row = await this.prisma.expense.findUnique({
      where: { id: message.expenseId },
    });
    if (row === null) {
      return { ok: false, reason: 'not_found' };
    }
    return { ok: true, expense: toSnapshot(row) };
  }

  async list(
    message: FinanceExpensesListMessage,
  ): Promise<FinanceExpensesListResponse> {
    const dateFilter: Prisma.DateTimeFilter = {
      ...(message.from === undefined ? {} : { gte: dayValue(message.from) }),
      ...(message.to === undefined ? {} : { lte: dayValue(message.to) }),
    };
    const where: Prisma.ExpenseWhereInput = {
      ...(message.categoryId === undefined
        ? {}
        : { categoryId: message.categoryId }),
      ...(message.accountId === undefined
        ? {}
        : { accountId: message.accountId }),
      ...(message.status === undefined ? {} : { status: message.status }),
      ...(message.from === undefined && message.to === undefined
        ? {}
        : { expenseDate: dateFilter }),
    };

    const sort = message.sort ?? 'expenseDate_desc';
    const cursor =
      message.cursor === undefined ? null : decodeExpenseCursor(message.cursor);
    let orderBy: Prisma.ExpenseOrderByWithRelationInput[];
    let cursorWhere: Prisma.ExpenseWhereInput | null = null;

    if (sort === 'amount_desc' || sort === 'amount_asc') {
      const descending = sort === 'amount_desc';
      orderBy = [
        { amount: descending ? 'desc' : 'asc' },
        { id: descending ? 'desc' : 'asc' },
      ];
      if (
        cursor !== null &&
        (cursor.sort === 'amount_desc' || cursor.sort === 'amount_asc')
      ) {
        cursorWhere = descending
          ? {
              OR: [
                { amount: { lt: cursor.amount } },
                { amount: cursor.amount, id: { lt: cursor.id } },
              ],
            }
          : {
              OR: [
                { amount: { gt: cursor.amount } },
                { amount: cursor.amount, id: { gt: cursor.id } },
              ],
            };
      }
    } else {
      const descending = sort === 'expenseDate_desc';
      orderBy = [
        { expenseDate: descending ? 'desc' : 'asc' },
        { createdAt: descending ? 'desc' : 'asc' },
        { id: descending ? 'desc' : 'asc' },
      ];
      if (
        cursor !== null &&
        (cursor.sort === 'expenseDate_desc' ||
          cursor.sort === 'expenseDate_asc')
      ) {
        const date = dayValue(cursor.expenseDate);
        const created = new Date(cursor.createdAt);
        cursorWhere = descending
          ? {
              OR: [
                { expenseDate: { lt: date } },
                { expenseDate: date, createdAt: { lt: created } },
                {
                  expenseDate: date,
                  createdAt: created,
                  id: { lt: cursor.id },
                },
              ],
            }
          : {
              OR: [
                { expenseDate: { gt: date } },
                { expenseDate: date, createdAt: { gt: created } },
                {
                  expenseDate: date,
                  createdAt: created,
                  id: { gt: cursor.id },
                },
              ],
            };
      }
    }

    const pageWhere =
      cursorWhere === null ? where : { AND: [where, cursorWhere] };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.expense.findMany({
        where: pageWhere,
        orderBy,
        take: message.limit + 1,
        skip: cursor === null ? message.offset : 0,
      }),
      this.prisma.expense.count({ where }),
    ]);
    const page = rows.slice(0, message.limit);
    const last = page[page.length - 1];
    const nextCursor =
      rows.length > message.limit && last !== undefined
        ? encodeExpenseCursor(toSnapshot(last), sort)
        : null;

    return {
      ok: true,
      expenses: page.map(toSnapshot),
      total,
      limit: message.limit,
      offset: message.offset,
      nextCursor,
    };
  }
}

type ExpenseRow = Prisma.ExpenseGetPayload<object>;

export function toSnapshot(row: ExpenseRow): ExpenseSnapshot {
  return {
    expenseId: row.id,
    docNo: row.docNo,
    categoryId: row.categoryId,
    accountId: row.accountId,
    description: row.description,
    payee: row.payee,
    amount: row.amount.toString(),
    currency: row.currency,
    fxRate: row.fxRate.toString(),
    amountBase: row.amountBase.toString(),
    expenseDate: dayText(row.expenseDate),
    reference: row.reference,
    equipmentId: row.equipmentId,
    status: row.status,
    voidedAt: row.voidedAt === null ? null : row.voidedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}
