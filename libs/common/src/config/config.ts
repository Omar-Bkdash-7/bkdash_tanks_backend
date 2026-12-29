import { z } from 'zod';

/**
 * Validated application configuration (docs/design/16-libs.md):
 * schema-checked at boot, fails fast, and always includes BASE_CURRENCY,
 * SECONDARY_CURRENCY and FACTORY_TIMEZONE.
 */
export interface AppConfig {
  port: number;
  logLevel: string;
  baseCurrency: string;
  secondaryCurrency: string;
  factoryTimezone: string;
  /**
   * Multiplier on an hour of overtime (09-hr.md rule 3). Configuration, not a
   * code constant, because the factory's overtime policy changes without a
   * deployment; 1.5 is the common rate.
   */
  payrollOvertimeCoefficient: number;
  /**
   * Decimal scales of the money contract (P0.4). They were controller
   * literals, which meant an operator could not lower them for a currency
   * with no minor unit without a code change. The maxima are the contract's
   * own: an amount has at most 2 decimals and a price at most 6 on the wire
   * (`docs/api/openapi.md` Money), so configuration may only go down.
   */
  money: {
    amountDecimals: number;
    priceDecimals: number;
    quantityDecimals: number;
  };
  /**
   * Page limits (P0.4). `maxLimit` is the hard cap every list route enforces,
   * so it may not exceed the 200 the contract documents.
   */
  pagination: {
    defaultLimit: number;
    maxLimit: number;
  };
  /**
   * Automatic USD→SYP market-rate import (finance service). Optional so the
   * test fixtures that build an AppConfig literal keep their old shape; a
   * missing block means the importer is off (the manual rates screen still
   * works).
   */
  exchangeRateImport?: {
    enabled: boolean;
    url: string;
    intervalSeconds: number;
  };
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const currencySchema = z
  .string()
  .trim()
  .refine((value) => /^[A-Za-z]{3}$/.test(value), {
    message: 'must be a 3-letter ISO 4217 currency code',
  })
  .transform((value) => value.toUpperCase());

const pinoLevels = [
  'fatal',
  'error',
  'warn',
  'info',
  'debug',
  'trace',
  'silent',
] as const;

export const envSchema = z
  .object({
    PORT: z.coerce
      .number()
      .int()
      .min(0)
      .max(65535)
      .default(3000)
      .describe('HTTP port for the application'),
    LOG_LEVEL: z.enum(pinoLevels).default('info'),
    BASE_CURRENCY: currencySchema.describe(
      'ISO 4217 code of the base (reporting/cost) currency',
    ),
    SECONDARY_CURRENCY: currencySchema.describe(
      'ISO 4217 code injected on invoices and payments',
    ),
    FACTORY_TIMEZONE: z
      .string()
      .trim()
      .refine(isValidTimeZone, {
        message: 'must be a valid IANA time zone name',
      })
      .describe('IANA time zone used to compute business dates'),
    PAYROLL_OVERTIME_COEFFICIENT: z.coerce
      .number()
      .min(1)
      .max(10)
      .default(1.5)
      .describe(
        'Multiplier on an hour of overtime when a payroll is calculated',
      ),
    // The maxima are the contract's decimal patterns, not policy: raising one
    // here would publish a value the OpenAPI schemas refuse.
    MONEY_AMOUNT_DECIMALS: z.coerce
      .number()
      .int()
      .min(0)
      .max(2)
      .default(2)
      .describe('Decimals of a money amount on the wire (0-2)'),
    MONEY_PRICE_DECIMALS: z.coerce
      .number()
      .int()
      .min(0)
      .max(6)
      .default(6)
      .describe('Decimals of a unit price on the wire (0-6)'),
    MONEY_QUANTITY_DECIMALS: z.coerce
      .number()
      .int()
      .min(0)
      .max(3)
      .default(3)
      .describe('Decimals of a quantity on the wire (0-3)'),
    PAGINATION_DEFAULT_LIMIT: z.coerce
      .number()
      .int()
      .min(1)
      .max(200)
      .default(50)
      .describe('Page size a list route uses when the client sends none'),
    PAGINATION_MAX_LIMIT: z.coerce
      .number()
      .int()
      .min(1)
      .max(200)
      .default(200)
      .describe('Hard cap on a list route page size (1-200)'),
    EXCHANGE_RATE_IMPORT_ENABLED: z
      .enum(['true', 'false'])
      .default('true')
      .describe(
        'Finance periodically imports the USD→SYP parallel-market rate (true/false)',
      ),
    EXCHANGE_RATE_IMPORT_URL: z
      .url()
      .default('https://sse.sp-today.com/snapshot')
      .describe('Keyless market-rate snapshot API read by finance'),
    EXCHANGE_RATE_IMPORT_INTERVAL_SECONDS: z.coerce
      .number()
      .int()
      .min(30)
      .max(86_400)
      .default(300)
      .describe('Seconds between two automatic exchange-rate imports (30-86400)'),
  })
  .refine((env) => env.BASE_CURRENCY !== env.SECONDARY_CURRENCY, {
    message: 'BASE_CURRENCY and SECONDARY_CURRENCY must differ',
    path: ['SECONDARY_CURRENCY'],
  })
  .refine((env) => env.PAGINATION_DEFAULT_LIMIT <= env.PAGINATION_MAX_LIMIT, {
    message: 'PAGINATION_DEFAULT_LIMIT must not exceed PAGINATION_MAX_LIMIT',
    path: ['PAGINATION_DEFAULT_LIMIT'],
  });

export type ValidatedEnv = z.infer<typeof envSchema>;

/** DI token carrying the validated {@link AppConfig}. */
export const CONFIG = Symbol('bkdash.config');

/**
 * Parses and validates raw environment values. Throws a single aggregated
 * error listing every offending variable so boot fails fast.
 */
export function loadConfig(
  env: Record<string, string | undefined> = process.env as Record<
    string,
    string | undefined
  >,
): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
    throw new Error(
      `Invalid environment configuration, fix before boot:\n${issues}`,
    );
  }
  const env2 = parsed.data;
  return Object.freeze({
    port: env2.PORT,
    logLevel: env2.LOG_LEVEL,
    baseCurrency: env2.BASE_CURRENCY,
    secondaryCurrency: env2.SECONDARY_CURRENCY,
    factoryTimezone: env2.FACTORY_TIMEZONE,
    payrollOvertimeCoefficient: env2.PAYROLL_OVERTIME_COEFFICIENT,
    money: {
      amountDecimals: env2.MONEY_AMOUNT_DECIMALS,
      priceDecimals: env2.MONEY_PRICE_DECIMALS,
      quantityDecimals: env2.MONEY_QUANTITY_DECIMALS,
    },
    pagination: {
      defaultLimit: env2.PAGINATION_DEFAULT_LIMIT,
      maxLimit: env2.PAGINATION_MAX_LIMIT,
    },
    exchangeRateImport: {
      enabled: env2.EXCHANGE_RATE_IMPORT_ENABLED === 'true',
      url: env2.EXCHANGE_RATE_IMPORT_URL,
      intervalSeconds: env2.EXCHANGE_RATE_IMPORT_INTERVAL_SECONDS,
    },
  } satisfies AppConfig);
}
