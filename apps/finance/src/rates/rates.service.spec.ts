import { describe, expect, it, vi } from 'vitest';
import {
  FINANCE_EXCHANGE_RATE_UPDATED_EVENT,
  decodeRateCursor,
  encodeRateCursor,
  financeExchangeRatesHistoryMessageSchema,
  type ExchangeRateHistoryRow,
} from '@bkdash/contracts';
import type { PrismaService } from '../prisma/prisma.service.js';
import { RatesService } from './rates.service.js';

/**
 * P0.3's rate log. The service is the only place the keyset cursor is
 * translated into SQL, so these tests pin three things that a wrong cursor
 * breaks silently: an off-by-one at the page boundary, a duplicated row when a
 * rate is inserted between two pages, and a filter that is applied but never
 * returned in `nextCursor` (which makes page 2 repeat page 1 forever).
 */

const NOW = new Date('2026-12-04T09:00:00.000Z');

interface Row {
  id: string;
  currency: string;
  rate: { toString(): string };
  effectiveAt: Date;
}

function row(id: string, effectiveAt: string, rate = '12500'): Row {
  return { id, currency: 'USD', rate: { toString: () => rate }, effectiveAt: new Date(effectiveAt) };
}

const ID = (n: number): string => `018f0000-0000-7000-8000-${String(n).padStart(12, '0')}`;

function service(rows: Row[]): {
  rates: RatesService;
  calls: { where?: unknown; orderBy?: unknown; take?: number }[];
} {
  const calls: { where?: unknown; orderBy?: unknown; take?: number }[] = [];
  const prisma = {
    exchangeRate: {
      findMany: async (args: { where?: unknown; orderBy?: unknown; take?: number }) => {
        calls.push(args);
        return rows.slice(0, args.take);
      },
    },
  } as unknown as PrismaService;
  const rates = new RatesService(prisma, {
    baseCurrency: 'SYP',
    outbox: { add: async () => undefined } as never,
    now: () => NOW,
  });
  return { rates, calls };
}

describe('RatesService.history (P0.3)', () => {
  it('reads one extra row and pages from the last row it returns', async () => {
    // Three rows, page size 2: the extra read is what proves a third exists.
    const { rates, calls } = service([
      row(ID(3), '2026-12-04T08:00:00.000Z'),
      row(ID(2), '2026-12-03T08:00:00.000Z'),
      row(ID(1), '2026-12-02T08:00:00.000Z'),
    ]);

    const page = await rates.history({ limit: 2 });

    expect(calls[0]?.take).toBe(3);
    expect(page.rates.map((rate) => rate.id)).toEqual([ID(3), ID(2)]);
    expect(page.baseCurrency).toBe('SYP');
    // The cursor points at the LAST row of the page, not the extra one.
    expect(decodeRateCursor(page.nextCursor as string)).toEqual({
      effectiveAt: '2026-12-03T08:00:00.000Z',
      id: ID(2),
    });
  });

  it('answers nextCursor: null when the page is the last one', async () => {
    const { rates } = service([row(ID(1), '2026-12-02T08:00:00.000Z')]);
    const page = await rates.history({ limit: 50 });
    expect(page.rates).toHaveLength(1);
    expect(page.nextCursor).toBeNull();
  });

  it('orders by effectiveAt then id, both descending', async () => {
    const { rates, calls } = service([]);
    await rates.history({ limit: 10 });
    expect(calls[0]?.orderBy).toEqual([{ effectiveAt: 'desc' }, { id: 'desc' }]);
  });

  it('translates the cursor into a strict keyset comparison', async () => {
    const { rates, calls } = service([]);
    const cursor = encodeRateCursor({
      id: ID(7),
      currency: 'USD',
      rate: '12500',
      effectiveAt: '2026-12-03T08:00:00.000Z',
    } satisfies ExchangeRateHistoryRow);

    await rates.history({ limit: 10, cursor });

    expect(calls[0]?.where).toMatchObject({
      OR: [
        { effectiveAt: { lt: new Date('2026-12-03T08:00:00.000Z') } },
        { effectiveAt: new Date('2026-12-03T08:00:00.000Z'), id: { lt: ID(7) } },
      ],
    });
  });

  it('maps from/to to an inclusive effectiveAt range and currency to a filter', async () => {
    const { rates, calls } = service([]);
    await rates.history({
      currency: 'USD',
      from: '2026-11-01T00:00:00.000Z',
      to: '2026-12-01T00:00:00.000Z',
      limit: 10,
    });
    expect(calls[0]?.where).toEqual({
      currency: 'USD',
      effectiveAt: {
        gte: new Date('2026-11-01T00:00:00.000Z'),
        lte: new Date('2026-12-01T00:00:00.000Z'),
      },
    });
  });

  it('keeps future-dated rates in the log', async () => {
    // `current` filters to now; the log must show a queued rate.
    const { rates } = service([row(ID(1), '2027-01-01T00:00:00.000Z')]);
    const page = await rates.history({ limit: 10 });
    expect(page.rates[0]?.effectiveAt).toBe('2027-01-01T00:00:00.000Z');
  });
});

describe('the history query contract (P0.3)', () => {
  it('defaults to 50 and refuses a page above 200', () => {
    expect(financeExchangeRatesHistoryMessageSchema.parse({}).limit).toBe(50);
    expect(financeExchangeRatesHistoryMessageSchema.safeParse({ limit: 200 }).success).toBe(true);
    expect(financeExchangeRatesHistoryMessageSchema.safeParse({ limit: 201 }).success).toBe(false);
    expect(financeExchangeRatesHistoryMessageSchema.safeParse({ limit: 0 }).success).toBe(false);
  });

  it('refuses from after to', () => {
    const result = financeExchangeRatesHistoryMessageSchema.safeParse({
      from: '2026-12-02T00:00:00.000Z',
      to: '2026-12-01T00:00:00.000Z',
    });
    expect(result.success).toBe(false);
  });

  it('refuses a cursor this route did not issue', () => {
    expect(
      financeExchangeRatesHistoryMessageSchema.safeParse({ cursor: 'not-a-cursor' }).success,
    ).toBe(false);
  });

  it('round-trips a cursor and rejects junk', () => {
    const cursor = encodeRateCursor({
      id: ID(9),
      currency: 'USD',
      rate: '12500',
      effectiveAt: '2026-12-03T08:00:00.000Z',
    });
    expect(decodeRateCursor(cursor)).toEqual({
      effectiveAt: '2026-12-03T08:00:00.000Z',
      id: ID(9),
    });
    expect(decodeRateCursor('')).toBeNull();
    expect(decodeRateCursor(Buffer.from('nonsense').toString('base64url'))).toBeNull();
  });
});

const IMPORT_ACTOR = '00000000-0000-4000-8000-000000000000';
const IMPORT_ROW = {
  id: '0190f0aa-0000-7000-8000-0000000000e1',
  currency: 'USD',
  rate: '14250',
  effectiveAt: NOW,
  source: 'IMPORTED',
  createdBy: IMPORT_ACTOR,
  createdAt: NOW,
};

function importService(latest: typeof IMPORT_ROW | null = null): {
  service: RatesService;
  create: ReturnType<typeof vi.fn>;
  add: ReturnType<typeof vi.fn>;
  findFirst: ReturnType<typeof vi.fn>;
} {
  const create = vi.fn(async () => IMPORT_ROW);
  const add = vi.fn(async () => undefined);
  const findFirst = vi.fn(async () => latest);
  const tx = {
    exchangeRate: { create },
    $executeRawUnsafe: vi.fn(async () => 1),
  };
  const prisma = {
    exchangeRate: { findFirst },
    $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) =>
      callback(tx),
    ),
  } as unknown as PrismaService;
  const service = new RatesService(prisma, {
    baseCurrency: 'SYP',
    outbox: { add } as never,
    now: () => NOW,
  });
  return { service, create, add, findFirst };
}

describe('RatesService.importRate', () => {
  it('records an IMPORTED row and publishes the updated event in one transaction', async () => {
    const { service, create, add } = importService(null);

    const result = await service.importRate({
      currency: 'USD',
      rate: '14250',
      actorId: IMPORT_ACTOR,
    });

    expect(result).toEqual({
      changed: true,
      rate: {
        currency: 'USD',
        rate: '14250',
        effectiveAt: NOW.toISOString(),
      },
    });
    expect(create).toHaveBeenCalledWith({
      data: {
        currency: 'USD',
        rate: '14250',
        effectiveAt: NOW,
        source: 'IMPORTED',
        createdBy: IMPORT_ACTOR,
      },
    });
    expect(add).toHaveBeenCalledTimes(1);
    const [tx, envelope, scope] = add.mock.calls[0] as [
      unknown,
      {
        type: string;
        producer: string;
        actor: { userId: string };
        data: Record<string, string>;
      },
      { aggregateType: string; aggregateId: string },
    ];
    expect(tx).toBeDefined();
    expect(envelope).toMatchObject({
      type: FINANCE_EXCHANGE_RATE_UPDATED_EVENT,
      producer: 'finance',
      actor: { userId: IMPORT_ACTOR },
      data: {
        currency: 'USD',
        rate: '14250',
        effectiveAt: NOW.toISOString(),
      },
    });
    expect(scope).toEqual({
      aggregateType: 'ExchangeRate',
      aggregateId: IMPORT_ROW.id,
    });
  });

  it('does not write or publish when the current rate already equals the fetched one', async () => {
    const { service, create, add } = importService(IMPORT_ROW);

    const result = await service.importRate({
      currency: 'USD',
      rate: '14250.000000',
      actorId: IMPORT_ACTOR,
    });

    expect(result.changed).toBe(false);
    expect(result.rate.rate).toBe('14250');
    expect(create).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });

  it('records a new row when the fetched rate moved', async () => {
    const { service, create, add } = importService(IMPORT_ROW);

    const result = await service.importRate({
      currency: 'USD',
      rate: '14300',
      actorId: IMPORT_ACTOR,
    });

    expect(result.changed).toBe(true);
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({ rate: '14300', source: 'IMPORTED' }),
    });
    expect(add).toHaveBeenCalledTimes(1);
  });

  it('refuses to import a rate for the base currency', async () => {
    const { service, create } = importService(null);

    await expect(
      service.importRate({ currency: 'SYP', rate: '1', actorId: IMPORT_ACTOR }),
    ).rejects.toThrow(/base currency/);
    expect(create).not.toHaveBeenCalled();
  });
});
