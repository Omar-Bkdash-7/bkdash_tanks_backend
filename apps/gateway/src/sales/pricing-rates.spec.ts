import type { AppConfig } from '@bkdash/common';
import { describe, expect, it } from 'vitest';
import { ExchangeRateCache } from '../finance/exchange-rates.js';
import { conversionRateOf, defaultDocumentFxRate } from './pricing-rates.js';

const config = {
  baseCurrency: 'SYP',
  secondaryCurrency: 'USD',
} as AppConfig;

function cache(): ExchangeRateCache {
  const rates = new ExchangeRateCache();
  rates.setBaseCurrency('SYP');
  rates.set('USD', '14250');
  return rates;
}

describe('ExchangeRateCache.exact', () => {
  it('returns the stored decimal string and one for the base currency', () => {
    const rates = cache();
    expect(rates.exact('USD')).toBe('14250');
    expect(rates.exact('SYP')).toBe('1');
    expect(rates.exact('EUR')).toBeUndefined();
  });

  it('leaves the base unresolved until finance primes the cache', () => {
    const rates = new ExchangeRateCache();
    rates.set('USD', '14250');
    expect(rates.exact('SYP')).toBeUndefined();
    expect(rates.official('USD')).toBe(14250);
  });
});

describe('gateway pricing rate helpers', () => {
  it('injects the secondary currency rate for tier conversion', () => {
    expect(conversionRateOf(cache(), config)).toBe('14250');
    expect(conversionRateOf(new ExchangeRateCache(), config)).toBeUndefined();
  });

  it('defaults fxRate only for a non-base document with a cached rate', () => {
    const rates = cache();
    expect(defaultDocumentFxRate(rates, config, 'USD')).toBe('14250');
    expect(defaultDocumentFxRate(rates, config, 'SYP')).toBeUndefined();
    expect(
      defaultDocumentFxRate(new ExchangeRateCache(), config, 'USD'),
    ).toBeUndefined();
    expect(defaultDocumentFxRate(rates, config, 'EUR')).toBeUndefined();
  });
});
