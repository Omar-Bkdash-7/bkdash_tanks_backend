import type { AppConfig } from '@bkdash/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../prisma/prisma.service.js';
import { ExchangeRateImportScheduler } from './exchange-rate-import.scheduler.js';

function config(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 3000,
    logLevel: 'silent',
    baseCurrency: 'SYP',
    secondaryCurrency: 'USD',
    factoryTimezone: 'Asia/Damascus',
    payrollOvertimeCoefficient: 1.5,
    money: { amountDecimals: 2, priceDecimals: 6, quantityDecimals: 3 },
    pagination: { defaultLimit: 50, maxLimit: 200 },
    exchangeRateImport: {
      enabled: true,
      url: 'https://rates.example.test/snapshot',
      intervalSeconds: 300,
    },
    ...overrides,
  };
}

function fakePrisma(): {
  prisma: PrismaService;
  findFirst: ReturnType<typeof vi.fn>;
  create: ReturnType<typeof vi.fn>;
} {
  let latest: Record<string, unknown> | null = null;
  const findFirst = vi.fn(async () => latest);
  const create = vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
    latest = {
      id: '0190f0aa-0000-7000-8000-0000000000e1',
      ...data,
      createdAt: new Date(),
    };
    return latest;
  });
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
  return { prisma, findFirst, create };
}

describe('ExchangeRateImportScheduler', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('does nothing when the import block is absent or disabled', () => {
    const { prisma, findFirst } = fakePrisma();
    const absent = new ExchangeRateImportScheduler(prisma, config({ exchangeRateImport: undefined }));
    absent.onApplicationBootstrap();
    absent.onApplicationShutdown();
    expect(findFirst).not.toHaveBeenCalled();

    const disabled = new ExchangeRateImportScheduler(
      prisma,
      config({
        exchangeRateImport: {
          enabled: false,
          url: 'https://rates.example.test/snapshot',
          intervalSeconds: 300,
        },
      }),
    );
    disabled.onApplicationBootstrap();
    disabled.onApplicationShutdown();
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('imports once at boot and again on its interval, stopping on shutdown', async () => {
    vi.useFakeTimers();
    const { prisma, findFirst, create } = fakePrisma();
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: true,
          data: { currencies: { 'USD:damascus': { sell: 14250 } } },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const scheduler = new ExchangeRateImportScheduler(prisma, config());

    scheduler.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(findFirst).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        currency: 'USD',
        rate: '14250',
        source: 'IMPORTED',
      }),
    });

    await vi.advanceTimersByTimeAsync(300_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenCalledTimes(1);

    scheduler.onApplicationShutdown();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('skips a non-SYP/USD deployment without touching the network', () => {
    const { prisma } = fakePrisma();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const scheduler = new ExchangeRateImportScheduler(
      prisma,
      config({ baseCurrency: 'USD', secondaryCurrency: 'EUR' }),
    );
    scheduler.onApplicationBootstrap();
    scheduler.onApplicationShutdown();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
