import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

const validEnv = {
  PORT: '8080',
  LOG_LEVEL: 'debug',
  BASE_CURRENCY: 'SYP',
  SECONDARY_CURRENCY: 'USD',
  FACTORY_TIMEZONE: 'Asia/Damascus',
} satisfies Record<string, string>;

describe('loadConfig (schema-validated, fail fast)', () => {
  it('accepts a valid environment and maps to a frozen AppConfig', () => {
    const config = loadConfig(validEnv);
    expect(config).toEqual({
      port: 8080,
      logLevel: 'debug',
      baseCurrency: 'SYP',
      secondaryCurrency: 'USD',
      factoryTimezone: 'Asia/Damascus',
      payrollOvertimeCoefficient: 1.5,
      money: { amountDecimals: 2, priceDecimals: 6, quantityDecimals: 3 },
      pagination: { defaultLimit: 50, maxLimit: 200 },
      exchangeRateImport: {
        enabled: true,
        url: 'https://sse.sp-today.com/snapshot',
        intervalSeconds: 300,
      },
    });
    expect(Object.isFrozen(config)).toBe(true);
  });

  it('reads the money and pagination scales from the environment (P0.4)', () => {
    const config = loadConfig({
      ...validEnv,
      MONEY_AMOUNT_DECIMALS: '0',
      MONEY_PRICE_DECIMALS: '4',
      MONEY_QUANTITY_DECIMALS: '2',
      PAGINATION_DEFAULT_LIMIT: '20',
      PAGINATION_MAX_LIMIT: '100',
    });
    expect(config.money).toEqual({ amountDecimals: 0, priceDecimals: 4, quantityDecimals: 2 });
    expect(config.pagination).toEqual({ defaultLimit: 20, maxLimit: 100 });
  });

  it('refuses a scale above the contract decimal pattern', () => {
    // An amount has at most 2 decimals on the wire; 3 would publish a value
    // the OpenAPI pattern refuses.
    expect(() => loadConfig({ ...validEnv, MONEY_AMOUNT_DECIMALS: '3' })).toThrow(
      /MONEY_AMOUNT_DECIMALS/,
    );
    expect(() => loadConfig({ ...validEnv, MONEY_PRICE_DECIMALS: '7' })).toThrow(
      /MONEY_PRICE_DECIMALS/,
    );
    expect(() => loadConfig({ ...validEnv, PAGINATION_MAX_LIMIT: '201' })).toThrow(
      /PAGINATION_MAX_LIMIT/,
    );
  });

  it('refuses a default page larger than the maximum', () => {
    expect(() =>
      loadConfig({ ...validEnv, PAGINATION_DEFAULT_LIMIT: '150', PAGINATION_MAX_LIMIT: '100' }),
    ).toThrow(/PAGINATION_DEFAULT_LIMIT/);
  });

  it('rejects a missing BASE_CURRENCY', () => {
    const { BASE_CURRENCY: _omitted, ...rest } = validEnv;
    expect(() => loadConfig(rest)).toThrow(/BASE_CURRENCY/);
  });

  it('rejects impossible values and lists every offending variable', () => {
    expect(() =>
      loadConfig({
        ...validEnv,
        PORT: 'not-a-port',
        FACTORY_TIMEZONE: 'Not/AZone',
        SECONDARY_CURRENCY: 'EURO',
      }),
    ).toThrow(/PORT/);
    try {
      loadConfig({
        ...validEnv,
        FACTORY_TIMEZONE: 'Not/AZone',
        SECONDARY_CURRENCY: 'EURO',
      });
      expect.unreachable('expected boot to fail');
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toMatch(/FACTORY_TIMEZONE/);
      expect(message).toMatch(/SECONDARY_CURRENCY/);
    }
  });

  it('rejects a 4-letter currency code', () => {
    expect(() =>
      loadConfig({ ...validEnv, BASE_CURRENCY: 'SYPD' }),
    ).toThrow(/3-letter ISO 4217/);
  });

  it('normalizes lowercase currency codes to uppercase', () => {
    const config = loadConfig({ ...validEnv, BASE_CURRENCY: 'syp' });
    expect(config.baseCurrency).toBe('SYP');
  });

  it('rejects identical BASE_CURRENCY and SECONDARY_CURRENCY', () => {
    expect(() =>
      loadConfig({ ...validEnv, SECONDARY_CURRENCY: 'SYP' }),
    ).toThrow(/must differ/);
  });

  it('rejects an unknown IANA time zone', () => {
    expect(() =>
      loadConfig({ ...validEnv, FACTORY_TIMEZONE: 'Factory/Nowhere' }),
    ).toThrow(/** throw aggregated message */ /FACTORY_TIMEZONE/);
  });

  it('coerces PORT from a string and defaults missing optional values', () => {
    const config = loadConfig({
      BASE_CURRENCY: 'SYP',
      SECONDARY_CURRENCY: 'USD',
      FACTORY_TIMEZONE: 'UTC',
    });
    expect(config.port).toBe(3000);
    expect(config.logLevel).toBe('info');
    expect(config.factoryTimezone).toBe('UTC');
    expect(config.payrollOvertimeCoefficient).toBe(1.5);
  });

  it('reads the exchange-rate import settings and validates their bounds', () => {
    const config = loadConfig({
      ...validEnv,
      EXCHANGE_RATE_IMPORT_ENABLED: 'false',
      EXCHANGE_RATE_IMPORT_URL: 'https://rates.example.test/snapshot',
      EXCHANGE_RATE_IMPORT_INTERVAL_SECONDS: '60',
    });
    expect(config.exchangeRateImport).toEqual({
      enabled: false,
      url: 'https://rates.example.test/snapshot',
      intervalSeconds: 60,
    });
    expect(() =>
      loadConfig({ ...validEnv, EXCHANGE_RATE_IMPORT_ENABLED: 'yes' }),
    ).toThrow(/EXCHANGE_RATE_IMPORT_ENABLED/);
    expect(() =>
      loadConfig({ ...validEnv, EXCHANGE_RATE_IMPORT_URL: 'not-a-url' }),
    ).toThrow(/EXCHANGE_RATE_IMPORT_URL/);
    expect(() =>
      loadConfig({ ...validEnv, EXCHANGE_RATE_IMPORT_INTERVAL_SECONDS: '10' }),
    ).toThrow(/EXCHANGE_RATE_IMPORT_INTERVAL_SECONDS/);
  });

  it('rejects a non-integer PORT', () => {
    expect(() => loadConfig({ ...validEnv, PORT: '3000.5' })).toThrow(/PORT/);
  });

  it('ignores unrelated environment variables', () => {
    const config = loadConfig({
      ...validEnv,
      SOME_RANDOM: 'value',
    });
    expect(config.baseCurrency).toBe('SYP');
  });
});
