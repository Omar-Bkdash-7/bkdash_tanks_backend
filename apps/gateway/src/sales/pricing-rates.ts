import type { AppConfig } from '@bkdash/common';
import type { ExchangeRateCache } from '../finance/exchange-rates.js';

/**
 * The gateway's bridge between finance's official rates and sales' pricing.
 *
 * Finance stores one rate per non-base currency: BASE units per one unit of
 * that currency. Sales never reads finance; the gateway reads the cache and
 * injects the rate into the internal message fields (`conversionRate` for
 * tier conversion, `fxRate`/`tenderFxRate` as a document default). A missing
 * rate is left absent: pricing refuses a cross-currency line (`no_price`) and
 * a non-base document is refused `missing_fx_rate`, never guessed.
 */

/**
 * The rate used to convert price-list tiers between the two configured
 * currencies: BASE per one SECONDARY unit, as finance stored it.
 */
export function conversionRateOf(
  rates: ExchangeRateCache,
  config: Pick<AppConfig, 'secondaryCurrency'>,
): string | undefined {
  return rates.exact(config.secondaryCurrency);
}

/**
 * The default document rate for `currency` when the caller did not supply
 * one. The base currency already means `'1'` in the service, so only a
 * non-base currency needs a value from the cache.
 */
export function defaultDocumentFxRate(
  rates: ExchangeRateCache,
  config: Pick<AppConfig, 'baseCurrency'>,
  currency: string,
): string | undefined {
  if (currency === config.baseCurrency) return undefined;
  return rates.exact(currency);
}
