import type {
  AccountTransferSnapshot,
  FinanceTransferCreateMessage,
  FinanceTransferCreateResponse,
  FinanceTransferGetMessage,
  FinanceTransferGetResponse,
  FinanceTransfersListMessage,
  FinanceTransfersListResponse,
  FinanceTransferVoidMessage,
  FinanceTransferVoidResponse,
} from '@bkdash/contracts';
import { decodeTransferCursor, encodeTransferCursor } from '@bkdash/contracts';
import { formatDocNo, nextDocNo } from '@bkdash/common';
import { Decimal } from 'decimal.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { recordAudit } from '../audit/audit-trail.js';
import { dayText, dayValue } from '../accounts/accounts.service.js';

export interface TransfersServiceOptions {
  /** The base currency; a rate is `BASE per one unit of the other side`. */
  baseCurrency: string;
  now?: () => Date;
}

/** How one side of a transfer was worked out. */
interface TransferPlan {
  rate: Decimal;
  toAmount: Decimal;
  fromAmountBase: Decimal;
  toAmountBase: Decimal;
}

/**
 * Transfers between two accounts (M5.6, `account_transfers` of 10-finance.md).
 *
 * Two accounts of one currency move money. Two accounts of different currencies
 * are a CURRENCY EXCHANGE: the design stores both amounts and the rate, and this
 * service derives the second amount from the first and the rate instead of
 * trusting a caller to keep the two consistent. The rate is the base currency's
 * value of one unit of the non-base currency, so exactly one side must be in the
 * base currency — a transfer between two secondary currencies has no single
 * rate to state and is refused (`unsupported_currency`), as is a rate that
 * cannot be found.
 *
 * The money moves as two `TRANSFER` ledger entries in one transaction: negative
 * on the source account, positive on the destination, each signed in its own
 * account's currency with its `amountBase`. Voiding writes the two mirrors
 * (`reversalOfId`) after claiming the transfer with a conditional update, so a
 * second void books nothing.
 */
export class TransfersService {
  private readonly baseCurrency: string;
  private readonly now: () => Date;

  constructor(
    private readonly prisma: PrismaService,
    options: TransfersServiceOptions,
  ) {
    this.baseCurrency = options.baseCurrency;
    this.now = options.now ?? (() => new Date());
  }

  async create(
    message: FinanceTransferCreateMessage,
  ): Promise<FinanceTransferCreateResponse> {
    const accounts = await this.prisma.financialAccount.findMany({
      where: { id: { in: [message.fromAccountId, message.toAccountId] } },
    });
    const from = accounts.find((account) => account.id === message.fromAccountId);
    const to = accounts.find((account) => account.id === message.toAccountId);

    if (from === undefined || to === undefined) {
      return { ok: false, reason: 'unknown_account' };
    }
    if (!from.isActive || !to.isActive) {
      return { ok: false, reason: 'inactive_account' };
    }
    if (from.id === to.id) {
      return { ok: false, reason: 'same_account' };
    }

    const fromAmount = new Decimal(message.fromAmount);
    const plan = await this.plan(message, from.currency, to.currency, fromAmount);
    if ('refused' in plan) {
      return { ok: false, reason: plan.refused };
    }

    const transferDate = dayValue(message.transferDate);
    const occurredAt = this.now();

    const row = await this.prisma.$transaction(async (tx) => {
      const docNo = formatDocNo(
        'TRF',
        transferDate.getUTCFullYear(),
        await nextDocNo(tx, 'TRF', transferDate.getUTCFullYear()),
      );

      const created = await tx.accountTransfer.create({
        data: {
          docNo,
          fromAccountId: from.id,
          toAccountId: to.id,
          fromAmount: fromAmount.toFixed(2),
          toAmount: plan.toAmount.toFixed(2),
          fxRate: plan.rate.toFixed(6),
          transferDate,
          note: message.note ?? null,
          createdBy: message.actor.userId,
          updatedBy: message.actor.userId,
        },
      });

      await tx.ledgerEntry.create({
        data: {
          accountId: from.id,
          amount: fromAmount.negated().toFixed(2),
          currency: from.currency,
          fxRate: plan.rate.toFixed(6),
          amountBase: plan.fromAmountBase.negated().toFixed(2),
          entryType: 'TRANSFER',
          sourceService: 'finance',
          sourceType: 'AccountTransfer',
          sourceId: created.id,
          idempotencyKey: `transfer:${created.id}:out`,
          businessDate: transferDate,
          occurredAt,
          description: message.note ?? `Transfer ${created.docNo}`,
          createdBy: message.actor.userId,
        },
      });

      await tx.ledgerEntry.create({
        data: {
          accountId: to.id,
          amount: plan.toAmount.toFixed(2),
          currency: to.currency,
          fxRate: plan.rate.toFixed(6),
          amountBase: plan.toAmountBase.toFixed(2),
          entryType: 'TRANSFER',
          sourceService: 'finance',
          sourceType: 'AccountTransfer',
          sourceId: created.id,
          idempotencyKey: `transfer:${created.id}:in`,
          businessDate: transferDate,
          occurredAt,
          description: message.note ?? `Transfer ${created.docNo}`,
          createdBy: message.actor.userId,
        },
      });

      await recordAudit(tx, {
        entityType: 'AccountTransfer',
        entityId: created.id,
        action: 'CREATE',
        changes: {
          docNo: [null, created.docNo],
          fromAmount: [null, created.fromAmount.toString()],
          toAmount: [null, created.toAmount.toString()],
          fxRate: [null, created.fxRate.toString()],
        },
        actorId: message.actor.userId,
      });

      return created;
    });

    return { ok: true, transfer: toSnapshot(row, from.currency, to.currency) };
  }

  async void(
    message: FinanceTransferVoidMessage,
  ): Promise<FinanceTransferVoidResponse> {
    const voidedAt = this.now();

    const outcome = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.accountTransfer.findUnique({
        where: { id: message.transferId },
      });
      if (existing === null) {
        return { ok: false, reason: 'not_found' } as const;
      }

      const claimed = await tx.accountTransfer.updateMany({
        where: { id: message.transferId, status: 'CONFIRMED' },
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

      const originals = await tx.ledgerEntry.findMany({
        where: {
          sourceType: 'AccountTransfer',
          sourceId: existing.id,
          reversalOfId: null,
        },
        orderBy: { idempotencyKey: 'asc' },
      });

      for (const original of originals) {
        await tx.ledgerEntry.create({
          data: {
            accountId: original.accountId,
            amount: new Decimal(original.amount.toString()).negated().toFixed(2),
            currency: original.currency,
            fxRate: original.fxRate.toString(),
            amountBase: new Decimal(original.amountBase.toString())
              .negated()
              .toFixed(2),
            entryType: 'TRANSFER',
            sourceService: 'finance',
            sourceType: 'AccountTransfer',
            sourceId: existing.id,
            reversalOfId: original.id,
            idempotencyKey: `transfer-void:${existing.id}:${original.id}`,
            businessDate: original.businessDate,
            occurredAt: voidedAt,
            description: `Void of ${existing.docNo}: ${message.reason}`,
            createdBy: message.actor.userId,
          },
        });
      }

      const updated = await tx.accountTransfer.findUniqueOrThrow({
        where: { id: existing.id },
        include: {
          fromAccount: { select: { currency: true } },
          toAccount: { select: { currency: true } },
        },
      });

      await recordAudit(tx, {
        entityType: 'AccountTransfer',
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
    return {
      ok: true,
      transfer: toSnapshot(
        outcome.row,
        outcome.row.fromAccount.currency,
        outcome.row.toAccount.currency,
      ),
    };
  }

  async get(
    message: FinanceTransferGetMessage,
  ): Promise<FinanceTransferGetResponse> {
    const row = await this.prisma.accountTransfer.findUnique({
      where: { id: message.transferId },
      include: {
        fromAccount: { select: { currency: true } },
        toAccount: { select: { currency: true } },
      },
    });
    if (row === null) {
      return { ok: false, reason: 'not_found' };
    }
    return {
      ok: true,
      transfer: toSnapshot(
        row,
        row.fromAccount.currency,
        row.toAccount.currency,
      ),
    };
  }

  /**
   * One page of transfers, newest first (P0.6).
   *
   * The filters are the ledger screen's: either account, the status and an
   * inclusive `transferDate` range where `from` and `to` are each optional, so
   * "since the first of the month" is one bound and not a fake second one.
   * `total` counts the FILTERED rows, so a pager can show real page counts.
   */
  async list(
    message: FinanceTransfersListMessage,
  ): Promise<FinanceTransfersListResponse> {
    const dates = {
      ...(message.from === undefined ? {} : { gte: dayValue(message.from) }),
      ...(message.to === undefined ? {} : { lte: dayValue(message.to) }),
    };
    const where: Prisma.AccountTransferWhereInput = {
      ...(message.fromAccountId === undefined
        ? {}
        : { fromAccountId: message.fromAccountId }),
      ...(message.toAccountId === undefined
        ? {}
        : { toAccountId: message.toAccountId }),
      ...(message.status === undefined ? {} : { status: message.status }),
      ...(Object.keys(dates).length === 0 ? {} : { transferDate: dates }),
    };

    const sort = message.sort ?? 'transferDate_desc';
    const cursor =
      message.cursor === undefined ? null : decodeTransferCursor(message.cursor);
    let orderBy: Prisma.AccountTransferOrderByWithRelationInput[];
    let cursorWhere: Prisma.AccountTransferWhereInput | null = null;

    if (sort === 'amount_desc' || sort === 'amount_asc') {
      const descending = sort === 'amount_desc';
      orderBy = [
        { fromAmount: descending ? 'desc' : 'asc' },
        { id: descending ? 'desc' : 'asc' },
      ];
      if (
        cursor !== null &&
        (cursor.sort === 'amount_desc' || cursor.sort === 'amount_asc')
      ) {
        cursorWhere = descending
          ? {
              OR: [
                { fromAmount: { lt: cursor.amount } },
                { fromAmount: cursor.amount, id: { lt: cursor.id } },
              ],
            }
          : {
              OR: [
                { fromAmount: { gt: cursor.amount } },
                { fromAmount: cursor.amount, id: { gt: cursor.id } },
              ],
            };
      }
    } else {
      const descending = sort === 'transferDate_desc';
      orderBy = [
        { transferDate: descending ? 'desc' : 'asc' },
        { docNo: descending ? 'desc' : 'asc' },
        { id: descending ? 'desc' : 'asc' },
      ];
      if (
        cursor !== null &&
        (cursor.sort === 'transferDate_desc' ||
          cursor.sort === 'transferDate_asc')
      ) {
        const date = dayValue(cursor.transferDate);
        cursorWhere = descending
          ? {
              OR: [
                { transferDate: { lt: date } },
                { transferDate: date, docNo: { lt: cursor.docNo } },
                {
                  transferDate: date,
                  docNo: cursor.docNo,
                  id: { lt: cursor.id },
                },
              ],
            }
          : {
              OR: [
                { transferDate: { gt: date } },
                { transferDate: date, docNo: { gt: cursor.docNo } },
                {
                  transferDate: date,
                  docNo: cursor.docNo,
                  id: { gt: cursor.id },
                },
              ],
            };
      }
    }

    const pageWhere =
      cursorWhere === null ? where : { AND: [where, cursorWhere] };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.accountTransfer.findMany({
        where: pageWhere,
        include: {
          fromAccount: { select: { currency: true } },
          toAccount: { select: { currency: true } },
        },
        orderBy,
        take: message.limit + 1,
        skip: cursor === null ? message.offset : 0,
      }),
      this.prisma.accountTransfer.count({ where }),
    ]);
    const page = rows.slice(0, message.limit);
    const last = page[page.length - 1];
    const lastSnapshot =
      last === undefined
        ? undefined
        : toSnapshot(last, last.fromAccount.currency, last.toAccount.currency);
    const nextCursor =
      rows.length > message.limit && lastSnapshot !== undefined
        ? encodeTransferCursor(lastSnapshot, sort)
        : null;

    return {
      ok: true,
      transfers: page.map((row) =>
        toSnapshot(row, row.fromAccount.currency, row.toAccount.currency),
      ),
      total,
      limit: message.limit,
      offset: message.offset,
      nextCursor,
    };
  }

  /**
   * The amounts and the rate of one transfer, or the refusal that stops it.
   * Same currency: one for one. Different currencies: the side that is not the
   * base currency is the one the rate describes.
   */
  private async plan(
    message: FinanceTransferCreateMessage,
    fromCurrency: string,
    toCurrency: string,
    fromAmount: Decimal,
  ): Promise<TransferPlan | { refused: 'unsupported_currency' | 'missing_rate' }> {
    if (fromCurrency === toCurrency) {
      return {
        rate: new Decimal(1),
        toAmount: fromAmount,
        fromAmountBase: fromAmount,
        toAmountBase: fromAmount,
      };
    }

    const nonBase =
      fromCurrency === this.baseCurrency
        ? toCurrency
        : toCurrency === this.baseCurrency
          ? fromCurrency
          : null;
    if (nonBase === null) {
      return { refused: 'unsupported_currency' };
    }

    let rate: Decimal;
    if (message.fxRate !== undefined) {
      rate = new Decimal(message.fxRate);
    } else {
      const official = await this.currentRate(nonBase);
      if (official === null) {
        return { refused: 'missing_rate' };
      }
      rate = official;
    }
    if (rate.lte(0)) {
      return { refused: 'missing_rate' };
    }

    // `rate` is base per one unit of the non-base currency.
    const toAmount =
      fromCurrency === nonBase
        ? fromAmount.times(rate)
        : fromAmount.dividedBy(rate).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

    const baseValue = (amount: Decimal, currency: string): Decimal =>
      (currency === this.baseCurrency ? amount : amount.times(rate)).toDecimalPlaces(
        2,
        Decimal.ROUND_HALF_UP,
      );

    return {
      rate,
      toAmount,
      fromAmountBase: baseValue(fromAmount, fromCurrency),
      toAmountBase: baseValue(toAmount, toCurrency),
    };
  }

  /** The latest official rate for `currency` that has taken effect, if any. */
  private async currentRate(currency: string): Promise<Decimal | null> {
    const row = await this.prisma.exchangeRate.findFirst({
      where: { currency, effectiveAt: { lte: this.now() } },
      orderBy: { effectiveAt: 'desc' },
    });
    return row === null ? null : new Decimal(row.rate.toString());
  }
}

type TransferRow = Prisma.AccountTransferGetPayload<object>;

/**
 * The table stores the two account ids; the currencies come from the accounts
 * (10-finance.md has no currency column on `account_transfers`, so there is
 * nothing here that could ever disagree with the account).
 */
export function toSnapshot(
  row: TransferRow,
  fromCurrency: string,
  toCurrency: string,
): AccountTransferSnapshot {
  return {
    transferId: row.id,
    docNo: row.docNo,
    fromAccountId: row.fromAccountId,
    toAccountId: row.toAccountId,
    fromCurrency,
    toCurrency,
    fromAmount: row.fromAmount.toString(),
    toAmount: row.toAmount.toString(),
    fxRate: row.fxRate.toString(),
    transferDate: dayText(row.transferDate),
    status: row.status,
    note: row.note,
    voidedAt: row.voidedAt === null ? null : row.voidedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}
