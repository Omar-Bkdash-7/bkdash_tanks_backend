import { Money, convertSettle, decimalOf, toBase } from '@bkdash/money';
import { configuredCurrencies } from '../money/currencies.js';

/**
 * Conversion between the deployment's two configured currencies for price-list
 * tiers. The rate is the one finance owns: BASE units per one SECONDARY unit
 * (`exchange_rates.rate`), injected by the gateway from its official-rate
 * cache — never guessed and never accepted from a client.
 *
 * Both directions round ROUND_HALF_UP at the TARGET currency's decimals (the
 * `Money` invariant): secondary → base via `toBase`, base → secondary via
 * `convertSettle`. A missing, malformed or non-positive rate answers `null`
 * so the caller can refuse the line (`no_price`) or keep the source row rather
 * than invent a price.
 */
export function convertPriceAmount(
  amount: string,
  fromCurrency: string,
  toCurrency: string,
  conversionRate: string | undefined,
): string | null {
  if (fromCurrency === toCurrency) {
    return amount;
  }
  if (conversionRate === undefined) {
    return null;
  }
  const currencies = configuredCurrencies();
  if (currencies === null) {
    return null;
  }
  const from = fromCurrency.trim().toUpperCase();
  const to = toCurrency.trim().toUpperCase();
  try {
    if (!decimalOf(conversionRate).gt(0)) {
      return null;
    }
    if (from === currencies.base && to === currencies.secondary) {
      // base / rate = secondary, rounded once at the secondary scale.
      return convertSettle(
        new Money(amount, currencies.base),
        '1',
        currencies.secondary,
        conversionRate,
      ).toString();
    }
    if (from === currencies.secondary && to === currencies.base) {
      // secondary × rate = base, rounded once at the base scale.
      return toBase(
        new Money(amount, currencies.secondary),
        conversionRate,
        currencies.base,
      ).toString();
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * The other configured currency when `currency` is one of the two, or `null`
 * for anything else (a price row in a third currency is never converted).
 */
export function otherConfiguredCurrency(currency: string): string | null {
  const currencies = configuredCurrencies();
  if (currencies === null) {
    return null;
  }
  const candidate = currency.trim().toUpperCase();
  if (candidate === currencies.base) {
    return currencies.secondary;
  }
  if (candidate === currencies.secondary) {
    return currencies.base;
  }
  return null;
}
