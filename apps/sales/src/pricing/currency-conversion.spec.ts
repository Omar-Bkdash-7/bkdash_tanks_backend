import { configureMoney } from '@bkdash/money';
import { describe, expect, it } from 'vitest';
import {
  convertPriceAmount,
  otherConfiguredCurrency,
} from './currency-conversion.js';

configureMoney({
  base: { code: 'SYP', decimals: 0 },
  secondary: { code: 'USD', decimals: 2 },
});

describe('convertPriceAmount', () => {
  it('converts secondary to base with the official rate', () => {
    expect(convertPriceAmount('1.25', 'USD', 'SYP', '14250')).toBe('17813');
    expect(convertPriceAmount('2.00', 'USD', 'SYP', '14250')).toBe('28500');
    // ROUND_HALF_UP at the base scale: 14250.5 -> 14251.
    expect(convertPriceAmount('1', 'USD', 'SYP', '14250.5')).toBe('14251');
  });

  it('converts base to secondary and rounds once at the secondary scale', () => {
    expect(convertPriceAmount('14250', 'SYP', 'USD', '14250')).toBe('1.00');
    expect(convertPriceAmount('13500', 'SYP', 'USD', '14250')).toBe('0.95');
    expect(convertPriceAmount('10000', 'SYP', 'USD', '14250')).toBe('0.70');
    // ROUND_HALF_UP: 1 SYP / 200 = 0.005 USD -> 0.01.
    expect(convertPriceAmount('1', 'SYP', 'USD', '200')).toBe('0.01');
  });

  it('returns the amount unchanged when the currencies already match', () => {
    expect(convertPriceAmount('12.5', 'USD', 'USD', undefined)).toBe('12.5');
    expect(convertPriceAmount('9000', 'SYP', 'SYP', '14250')).toBe('9000');
  });

  it('returns null when no valid rate is available', () => {
    expect(convertPriceAmount('1', 'USD', 'SYP', undefined)).toBeNull();
    expect(convertPriceAmount('1', 'USD', 'SYP', '')).toBeNull();
    expect(convertPriceAmount('1', 'USD', 'SYP', '0')).toBeNull();
    expect(convertPriceAmount('1', 'USD', 'SYP', '-1')).toBeNull();
    expect(convertPriceAmount('1', 'USD', 'SYP', 'not-a-rate')).toBeNull();
  });

  it('never converts a third currency or a malformed amount', () => {
    expect(convertPriceAmount('4', 'EUR', 'USD', '14250')).toBeNull();
    expect(convertPriceAmount('4', 'USD', 'EUR', '14250')).toBeNull();
    expect(convertPriceAmount('nope', 'USD', 'SYP', '14250')).toBeNull();
  });
});

describe('otherConfiguredCurrency', () => {
  it('maps each configured currency to the other and rejects a third', () => {
    expect(otherConfiguredCurrency('SYP')).toBe('USD');
    expect(otherConfiguredCurrency('USD')).toBe('SYP');
    expect(otherConfiguredCurrency('EUR')).toBeNull();
  });
});
