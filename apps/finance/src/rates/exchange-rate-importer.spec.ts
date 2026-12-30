import { describe, expect, it, vi } from 'vitest';
import {
  EXCHANGE_RATE_IMPORT_ACTOR_ID,
  ExchangeRateImporter,
  parseUsdSypSell,
} from './exchange-rate-importer.js';
import type { RatesService } from './rates.service.js';

const SNAPSHOT = {
  ok: true,
  data: {
    currencies: {
      'USD:damascus': { buy: 14175, sell: 14250, change: 0.18 },
      'EUR:damascus': { buy: 15060, sell: 15260, change: 0.2 },
    },
  },
};

function importerWith(input: {
  rates?: Partial<Pick<RatesService, 'importRate'>>;
  fetchImpl?: typeof fetch;
  baseCurrency?: string;
  secondaryCurrency?: string;
} = {}): {
  importer: ExchangeRateImporter;
  importRate: ReturnType<typeof vi.fn>;
} {
  const importRate = vi.fn(
    input.rates?.importRate ??
      (async ({ rate }: { rate: string }) => ({
        changed: true,
        rate: {
          currency: 'USD',
          rate,
          effectiveAt: '2026-12-29T10:00:00.000Z',
        },
      })),
  );
  const importer = new ExchangeRateImporter({
    rates: { importRate } as unknown as RatesService,
    baseCurrency: input.baseCurrency ?? 'SYP',
    secondaryCurrency: input.secondaryCurrency ?? 'USD',
    url: 'https://rates.example.test/snapshot',
    fetchImpl:
      input.fetchImpl ??
      (vi.fn(async () => new Response(JSON.stringify(SNAPSHOT), { status: 200 })) as typeof fetch),
  });
  return { importer, importRate };
}

describe('parseUsdSypSell', () => {
  it('reads the Damascus parallel-market sell price as dec(12,6)', () => {
    expect(parseUsdSypSell(SNAPSHOT)).toBe('14250');
    expect(
      parseUsdSypSell({
        ok: true,
        data: { currencies: { 'USD:damascus': { sell: '14250.1234567' } } },
      }),
    ).toBe('14250.123457');
  });

  it('rejects missing, failed, non-positive or malformed payloads', () => {
    expect(parseUsdSypSell(null)).toBeNull();
    expect(parseUsdSypSell({ ok: false, data: SNAPSHOT.data })).toBeNull();
    expect(
      parseUsdSypSell({ ok: true, data: { currencies: {} } }),
    ).toBeNull();
    expect(
      parseUsdSypSell({
        ok: true,
        data: { currencies: { 'USD:damascus': { sell: 0 } } },
      }),
    ).toBeNull();
    expect(
      parseUsdSypSell({
        ok: true,
        data: { currencies: { 'USD:damascus': { sell: '-1' } } },
      }),
    ).toBeNull();
    expect(
      parseUsdSypSell({
        ok: true,
        data: { currencies: { 'USD:damascus': { sell: 'abc' } } },
      }),
    ).toBeNull();
  });
});

describe('ExchangeRateImporter', () => {
  it('fetches the snapshot and records its sell price as an imported rate', async () => {
    const { importer, importRate } = importerWith();

    const outcome = await importer.importOnce();

    expect(outcome).toEqual({ status: 'imported', rate: '14250' });
    expect(importRate).toHaveBeenCalledWith({
      currency: 'USD',
      rate: '14250',
      actorId: EXCHANGE_RATE_IMPORT_ACTOR_ID,
    });
  });

  it('is a no-op when the fetched rate equals the current one', async () => {
    const { importer } = importerWith({
      rates: {
        importRate: async () => ({
          changed: false,
          rate: {
            currency: 'USD',
            rate: '14250',
            effectiveAt: '2026-12-29T10:00:00.000Z',
          },
        }),
      },
    });

    await expect(importer.importOnce()).resolves.toEqual({
      status: 'unchanged',
      rate: '14250',
    });
  });

  it('logs and fails softly on HTTP, network, JSON and payload errors', async () => {
    const warn = vi.fn();
    const logger = { warn } as never;
    const fetchWith = (impl: () => Promise<Response>): typeof fetch =>
      vi.fn(impl) as unknown as typeof fetch;

    const httpError = new ExchangeRateImporter({
      rates: { importRate: vi.fn() } as unknown as RatesService,
      baseCurrency: 'SYP',
      secondaryCurrency: 'USD',
      url: 'https://rates.example.test/snapshot',
      logger,
      fetchImpl: fetchWith(async () => new Response('{}', { status: 503 })),
    });
    await expect(httpError.importOnce()).resolves.toEqual({
      status: 'failed',
      reason: 'http_503',
    });

    const networkError = new ExchangeRateImporter({
      rates: { importRate: vi.fn() } as unknown as RatesService,
      baseCurrency: 'SYP',
      secondaryCurrency: 'USD',
      url: 'https://rates.example.test/snapshot',
      logger,
      fetchImpl: fetchWith(async () => {
        throw new Error('offline');
      }),
    });
    await expect(networkError.importOnce()).resolves.toEqual({
      status: 'failed',
      reason: 'offline',
    });

    const invalidJson = new ExchangeRateImporter({
      rates: { importRate: vi.fn() } as unknown as RatesService,
      baseCurrency: 'SYP',
      secondaryCurrency: 'USD',
      url: 'https://rates.example.test/snapshot',
      logger,
      fetchImpl: fetchWith(async () => new Response('not json', { status: 200 })),
    });
    await expect(invalidJson.importOnce()).resolves.toMatchObject({
      status: 'failed',
    });

    const badPayload = new ExchangeRateImporter({
      rates: { importRate: vi.fn() } as unknown as RatesService,
      baseCurrency: 'SYP',
      secondaryCurrency: 'USD',
      url: 'https://rates.example.test/snapshot',
      logger,
      fetchImpl: fetchWith(
        async () =>
          new Response(JSON.stringify({ ok: true, data: { currencies: {} } }), {
            status: 200,
          }),
      ),
    });
    await expect(badPayload.importOnce()).resolves.toEqual({
      status: 'failed',
      reason: 'unparseable_snapshot',
    });

    expect(warn).toHaveBeenCalled();
  });

  it('skips the import when the deployment is not SYP/USD', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const { importer, importRate } = importerWith({
      baseCurrency: 'USD',
      secondaryCurrency: 'EUR',
      fetchImpl,
    });

    await expect(importer.importOnce()).resolves.toEqual({
      status: 'skipped',
      reason: 'unsupported_currency_pair',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(importRate).not.toHaveBeenCalled();
  });
});
