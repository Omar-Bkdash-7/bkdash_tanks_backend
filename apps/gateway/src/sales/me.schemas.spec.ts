import { describe, expect, it } from 'vitest';
import { createOrderBodySchema } from './me.schemas.js';

const lines = [{ itemId: '018f0000-0000-7cc2-9d3e-0000000000a1', quantity: '1' }];

describe('createOrderBodySchema requested date', () => {
  it('requires a requested date for pickup', () => {
    const result = createOrderBodySchema.safeParse({
      currency: 'SYP',
      deliveryMethod: 'PICKUP',
      lines,
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toEqual([
        expect.objectContaining({
          path: ['requestedDeliveryDate'],
          code: 'custom',
        }),
      ]);
    }
  });

  it('accepts pickup with a requested date', () => {
    const result = createOrderBodySchema.safeParse({
      currency: 'SYP',
      deliveryMethod: 'PICKUP',
      requestedDeliveryDate: '2027-01-15',
      lines,
    });

    expect(result.success).toBe(true);
  });

  it('keeps the requested date optional for delivery', () => {
    const result = createOrderBodySchema.safeParse({
      currency: 'SYP',
      deliveryMethod: 'DELIVERY',
      lines,
    });

    expect(result.success).toBe(true);
  });
});
