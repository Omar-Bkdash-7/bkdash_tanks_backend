import { Decimal } from 'decimal.js';
import type { Logger as PinoLogger } from 'pino';
import type { RatesService } from './rates.service.js';

/**
 * Finance's automatic USD→SYP rate import.
 *
 * The deployment prices in SYP and quotes USD, so the rate that matters is
 * the parallel-market rate in Damascus. The keyless snapshot at
 * `sse.sp-today.com` publishes it as `data.currencies["USD:damascus"].sell`
 * (SYP per one USD, the selling side — the price the market actually asks).
 *
 * The importer is a poller, not a source of truth: it validates the fetched
 * value strictly (positive, fits `Decimal(18,6)`), lets `RatesService` skip an
 * unchanged rate, and records a changed one as `IMPORTED` with the same
 * outbox event a manual entry publishes. A missing or surprising payload is
 * logged and ignored — the last recorded rate (manual or imported) stays in
 * force; the importer never guesses.
 */

/** The system actor recorded on imported rows (no auth user exists). */
export const EXCHANGE_RATE_IMPORT_ACTOR_ID =
  '00000000-0000-4000-8000-000000000000';

/** The snapshot key and pair this importer understands. */
const SNAPSHOT_KEY = 'USD:damascus';

export type ExchangeRateImportOutcome =
  | { status: 'imported'; rate: string }
  | { status: 'unchanged'; rate: string }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Reads `data.currencies["USD:damascus"].sell` as a canonical dec(18,6) string,
 * or `null` for any payload that does not carry a usable positive rate.
 */
export function parseUsdSypSell(payload: unknown): string | null {
  if (!isRecord(payload)) return null;
  if (payload['ok'] === false) return null;
  const data = payload['data'];
  if (!isRecord(data)) return null;
  const currencies = data['currencies'];
  if (!isRecord(currencies)) return null;
  const entry = currencies[SNAPSHOT_KEY];
  if (!isRecord(entry)) return null;
  const raw = entry['sell'];
  if (typeof raw !== 'number' && typeof raw !== 'string') return null;
  const text = String(raw).trim();
  if (!/^\d+(\.\d+)?$/.test(text)) return null;

  let amount: Decimal;
  try {
    amount = new Decimal(text);
  } catch {
    return null;
  }
  if (!amount.isFinite() || amount.lte(0)) return null;

  const rounded = amount.toDecimalPlaces(6, Decimal.ROUND_HALF_UP);
  let fixed = rounded.toFixed(6);
  if (fixed.includes('.')) {
    fixed = fixed.replace(/0+$/, '').replace(/\.$/, '');
  }
  if (!/^\d{1,12}(\.\d{1,6})?$/.test(fixed) || fixed === '0') return null;
  return fixed;
}

export class ExchangeRateImporter {
  private readonly rates: RatesService;
  private readonly baseCurrency: string;
  private readonly secondaryCurrency: string;
  private readonly url: string;
  private readonly actorId: string;
  private readonly fetchImpl: typeof fetch;
  private readonly logger?: PinoLogger;
  private readonly timeoutMs: number;

  constructor(deps: {
    rates: RatesService;
    baseCurrency: string;
    secondaryCurrency: string;
    url: string;
    actorId?: string;
    fetchImpl?: typeof fetch;
    logger?: PinoLogger;
    timeoutMs?: number;
  }) {
    this.rates = deps.rates;
    this.baseCurrency = deps.baseCurrency;
    this.secondaryCurrency = deps.secondaryCurrency;
    this.url = deps.url;
    this.actorId = deps.actorId ?? EXCHANGE_RATE_IMPORT_ACTOR_ID;
    this.fetchImpl = deps.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.logger = deps.logger;
    this.timeoutMs = deps.timeoutMs ?? 15_000;
  }

  /** One fetch-and-record pass. Never throws for a network or payload fault. */
  async importOnce(): Promise<ExchangeRateImportOutcome> {
    if (this.baseCurrency !== 'SYP' || this.secondaryCurrency !== 'USD') {
      return { status: 'skipped', reason: 'unsupported_currency_pair' };
    }

    let response: Response;
    try {
      response = await this.fetchImpl(this.url, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger?.warn(
        { err: reason, url: this.url },
        'finance.exchange_rate.import_fetch_failed',
      );
      return { status: 'failed', reason };
    }

    if (!response.ok) {
      const reason = `http_${response.status}`;
      this.logger?.warn(
        { status: response.status, url: this.url },
        'finance.exchange_rate.import_fetch_failed',
      );
      return { status: 'failed', reason };
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger?.warn(
        { err: reason, url: this.url },
        'finance.exchange_rate.import_invalid_json',
      );
      return { status: 'failed', reason };
    }

    const rate = parseUsdSypSell(payload);
    if (rate === null) {
      const reason = 'unparseable_snapshot';
      this.logger?.warn({ url: this.url }, 'finance.exchange_rate.import_unparseable');
      return { status: 'failed', reason };
    }

    try {
      const result = await this.rates.importRate({
        currency: this.secondaryCurrency,
        rate,
        actorId: this.actorId,
      });
      if (result.changed) {
        this.logger?.info(
          {
            currency: result.rate.currency,
            rate: result.rate.rate,
            effectiveAt: result.rate.effectiveAt,
          },
          'finance.exchange_rate.imported',
        );
        return { status: 'imported', rate: result.rate.rate };
      }
      return { status: 'unchanged', rate: result.rate.rate };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger?.warn(
        { err: reason },
        'finance.exchange_rate.import_persist_failed',
      );
      return { status: 'failed', reason };
    }
  }
}
