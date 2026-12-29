import type {
  ExchangeRateHistoryRow,
  ExchangeRateSnapshot,
  FinanceExchangeRateSetMessage,
  FinanceExchangeRateSetResponse,
  FinanceExchangeRatesCurrentMessage,
  FinanceExchangeRatesCurrentResponse,
  FinanceExchangeRatesHistoryMessage,
  FinanceExchangeRatesHistoryResponse,
} from '@bkdash/contracts';
import { decodeRateCursor, encodeRateCursor } from '@bkdash/contracts';
import {
  FINANCE_EXCHANGE_RATE_UPDATED_EVENT,
  makeEventEnvelope,
  newEventId,
} from '@bkdash/contracts';
import { Decimal } from 'decimal.js';
import type { OutboxService } from '@bkdash/outbox';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';

export interface RatesServiceOptions {
  /** The base currency: it has no row — it is worth one of itself. */
  baseCurrency: string;
  outbox: OutboxService;
  now?: () => Date;
}

/**
 * Official exchange rates (M5.6, `exchange_rates` of 10-finance.md).
 *
 * A rate is `BASE per one unit of currency`, entered with an effective instant;
 * the current rate is the latest row with `effectiveAt <= now`, so a future
 * rate can be queued without changing today's screens. Every row publishes
 * `finance.exchange-rate.updated.v1` from the same transaction, which is how the
 * gateway keeps its cached current rate fresh without polling.
 *
 * The base currency has no row: `set` refuses it (`base_currency`) instead of
 * storing a meaningless `1` that someone might later edit.
 */
export class RatesService {
  private readonly baseCurrency: string;
  private readonly outbox: OutboxService;
  private readonly now: () => Date;

  constructor(
    private readonly prisma: PrismaService,
    options: RatesServiceOptions,
  ) {
    this.baseCurrency = options.baseCurrency;
    this.outbox = options.outbox;
    this.now = options.now ?? (() => new Date());
  }

  async set(
    message: FinanceExchangeRateSetMessage,
  ): Promise<FinanceExchangeRateSetResponse> {
    if (message.currency === this.baseCurrency) {
      return { ok: false, reason: 'base_currency' };
    }

    const now = this.now();
    const effectiveAt =
      message.effectiveAt === undefined ? now : new Date(message.effectiveAt);

    const row = await this.record({
      currency: message.currency,
      rate: message.rate,
      effectiveAt,
      source: 'MANUAL',
      actorId: message.actor.userId,
      occurredAt: now,
    });

    return { ok: true, rate: toSnapshot(row) };
  }

  /**
   * Imports one fetched market rate. Unlike a manual entry, an unchanged rate
   * is a no-op: the importer polls on a schedule and must not fill the log
   * (or publish an event) when the market did not move. A new value is
   * recorded as `IMPORTED` and publishes `finance.exchange-rate.updated.v1`
   * from the same transaction, so the gateway cache and pricing follow it.
   */
  async importRate(input: {
    currency: string;
    rate: string;
    actorId: string;
    effectiveAt?: Date;
  }): Promise<{ changed: boolean; rate: ExchangeRateSnapshot }> {
    if (input.currency === this.baseCurrency) {
      throw new Error(
        `finance: the base currency ${this.baseCurrency} has no exchange rate`,
      );
    }
    const now = this.now();
    const effectiveAt = input.effectiveAt ?? now;
    const latest = await this.prisma.exchangeRate.findFirst({
      where: { currency: input.currency, effectiveAt: { lte: effectiveAt } },
      orderBy: [{ effectiveAt: 'desc' }, { id: 'desc' }],
    });
    if (
      latest !== null &&
      new Decimal(latest.rate.toString()).eq(new Decimal(input.rate))
    ) {
      return { changed: false, rate: toSnapshot(latest) };
    }

    const created = await this.record({
      currency: input.currency,
      rate: input.rate,
      effectiveAt,
      source: 'IMPORTED',
      actorId: input.actorId,
      occurredAt: now,
    });
    return { changed: true, rate: toSnapshot(created) };
  }

  /** Writes the rate row and its outbox event in one transaction. */
  private async record(input: {
    currency: string;
    rate: string;
    effectiveAt: Date;
    source: 'MANUAL' | 'IMPORTED';
    actorId: string;
    occurredAt: Date;
  }): Promise<RateRow> {
    return this.prisma.$transaction(async (tx) => {
      const created = await tx.exchangeRate.create({
        data: {
          currency: input.currency,
          rate: input.rate,
          effectiveAt: input.effectiveAt,
          source: input.source,
          createdBy: input.actorId,
        },
      });

      await this.outbox.add(
        tx,
        makeEventEnvelope({
          type: FINANCE_EXCHANGE_RATE_UPDATED_EVENT,
          version: 1,
          producer: 'finance',
          occurredAt: input.occurredAt.toISOString(),
          correlationId: newEventId(),
          actor: { userId: input.actorId },
          data: {
            currency: created.currency,
            rate: created.rate.toString(),
            effectiveAt: created.effectiveAt.toISOString(),
          },
        }),
        { aggregateType: 'ExchangeRate', aggregateId: created.id },
      );

      return created;
    });
  }

  /**
   * One row per currency — the latest that has taken effect. Read by the
   * gateway (`finance.exchange-rates.current`) to prime its cache and by entry
   * screens to prefill a rate.
   */
  async current(
    message: FinanceExchangeRatesCurrentMessage,
  ): Promise<FinanceExchangeRatesCurrentResponse> {
    const now = this.now();
    const rows = await this.prisma.exchangeRate.findMany({
      where: {
        ...(message.currency === undefined
          ? {}
          : { currency: message.currency }),
        effectiveAt: { lte: now },
      },
      orderBy: [{ currency: 'asc' }, { effectiveAt: 'desc' }],
    });

    const latest = new Map<string, ExchangeRateSnapshot>();
    for (const row of rows) {
      if (!latest.has(row.currency)) {
        latest.set(row.currency, toSnapshot(row));
      }
    }

    return {
      ok: true,
      baseCurrency: this.baseCurrency,
      rates: [...latest.values()],
    };
  }

  /**
   * The rate log, newest first (P0.3). Keyset, not offset: `(effectiveAt, id)`
   * is the sort key, so a rate entered between two pages cannot duplicate or
   * hide a row. The extra row read tells us whether another page exists
   * without a second `count` query.
   *
   * Future-dated rows are INCLUDED: a queued rate is a fact the finance screen
   * must show, and `current` is the route that filters to `effectiveAt <= now`.
   */
  async history(
    message: FinanceExchangeRatesHistoryMessage,
  ): Promise<FinanceExchangeRatesHistoryResponse> {
    const cursor =
      message.cursor === undefined ? null : decodeRateCursor(message.cursor);

    const effectiveAt: Prisma.DateTimeFilter = {};
    if (message.from !== undefined) effectiveAt.gte = new Date(message.from);
    if (message.to !== undefined) effectiveAt.lte = new Date(message.to);

    const rows = await this.prisma.exchangeRate.findMany({
      where: {
        ...(message.currency === undefined
          ? {}
          : { currency: message.currency }),
        ...(message.from === undefined && message.to === undefined
          ? {}
          : { effectiveAt }),
        ...(cursor === null
          ? {}
          : {
              OR: [
                { effectiveAt: { lt: new Date(cursor.effectiveAt) } },
                {
                  effectiveAt: new Date(cursor.effectiveAt),
                  id: { lt: cursor.id },
                },
              ],
            }),
      },
      orderBy: [{ effectiveAt: 'desc' }, { id: 'desc' }],
      take: message.limit + 1,
    });

    const page = rows.slice(0, message.limit).map(toHistoryRow);
    const last = page[page.length - 1];

    return {
      ok: true,
      baseCurrency: this.baseCurrency,
      rates: page,
      nextCursor:
        rows.length > message.limit && last !== undefined
          ? encodeRateCursor(last)
          : null,
    };
  }
}

type RateRow = Prisma.ExchangeRateGetPayload<object>;

function toSnapshot(row: RateRow): ExchangeRateSnapshot {
  return {
    currency: row.currency,
    rate: row.rate.toString(),
    effectiveAt: row.effectiveAt.toISOString(),
  };
}

function toHistoryRow(row: RateRow): ExchangeRateHistoryRow {
  return { ...toSnapshot(row), id: row.id };
}
