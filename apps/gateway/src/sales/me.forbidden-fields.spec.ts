import { describe, expect, it } from 'vitest';
import { forbiddenOrderFields } from './me.rules.js';

/**
 * The customer order route must REFUSE the fields the server owns (P0.5).
 * Before this guard a CUSTOMER_APP caller could send `fxRate`, `discountAmount`,
 * `taxAmount`, `deliveryFee`, `orderDate` and `internalNote`, and the service
 * wrote them — a customer could price their own order.
 */
describe('forbiddenOrderFields', () => {
  it('passes a body that only sends what a customer decides', () => {
    expect(
      forbiddenOrderFields({
        currency: 'SYP',
        deliveryMethod: 'PICKUP',
        customerNote: 'call before delivery',
        lines: [{ itemId: '018f0000-0000-7cc2-9d3e-0000000000a1', quantity: '3' }],
      }),
    ).toEqual([]);
  });

  it('names every server-owned field that was sent', () => {
    expect(
      forbiddenOrderFields({ fxRate: '1', discountAmount: '0', internalNote: 'x', taxAmount: '0' }),
    ).toEqual(['fxRate', 'discountAmount', 'taxAmount', 'internalNote']);
  });

  it('flags each field independently', () => {
    for (const field of [
      'fxRate',
      'conversionRate',
      'orderDate',
      'discountAmount',
      'taxAmount',
      'deliveryFee',
      'internalNote',
    ]) {
      expect(forbiddenOrderFields({ [field]: 'x' }), field).toEqual([field]);
    }
  });

  it('is not fooled by a non-object body', () => {
    expect(forbiddenOrderFields(undefined)).toEqual([]);
    expect(forbiddenOrderFields(null)).toEqual([]);
    expect(forbiddenOrderFields('fxRate')).toEqual([]);
    expect(forbiddenOrderFields(['fxRate'])).toEqual([]);
  });

  it('leaves a line price to the claim check, not this guard', () => {
    // `unitPrice` is allowed for a caller with sales:override-price (403
    // without it), so it is NOT in the forbidden set.
    expect(
      forbiddenOrderFields({ lines: [{ itemId: 'x', quantity: '1', unitPrice: '5' }] }),
    ).toEqual([]);
  });
});
