import { configureMoney } from '@bkdash/money';
import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../prisma/prisma.service.js';
import { priceDocumentLines } from './document-pricing.js';
import type { OrderItemsResolver } from './order-items-resolver.js';

configureMoney({
  base: { code: 'SYP', decimals: 0 },
  secondary: { code: 'USD', decimals: 2 },
});

const ITEM_ID = '0190f0aa-0000-7000-8000-0000000000d1';
const ITEM = {
  itemId: ITEM_ID,
  sku: 'CEM-50',
  name: 'Cement 50 kg',
  unitCode: 'BAG',
};

interface TestTier {
  itemId: string;
  currency: string;
  minQty: string;
  unitPrice: string;
}

function depsWith(tiers: readonly TestTier[]): {
  prisma: PrismaService;
  items: OrderItemsResolver;
  findMany: ReturnType<typeof vi.fn>;
} {
  const findMany = vi.fn(async () => tiers);
  const prisma = {
    priceList: { findFirst: vi.fn(async () => ({ id: 'list-1' })) },
    priceListItem: { findMany },
  } as unknown as PrismaService;
  const items: OrderItemsResolver = {
    resolve: vi.fn(async () => ({ ok: true as const, item: ITEM })),
  };
  return { prisma, items, findMany };
}

describe('priceDocumentLines currency conversion', () => {
  it('prices a USD document from SYP tiers with the official rate', async () => {
    const { prisma, items, findMany } = depsWith([
      { itemId: ITEM_ID, currency: 'SYP', minQty: '1', unitPrice: '14250' },
      { itemId: ITEM_ID, currency: 'SYP', minQty: '10', unitPrice: '13500' },
    ]);

    const outcome = await priceDocumentLines(
      { prisma, items },
      {
        customer: { priceListId: 'list-1' },
        currency: 'USD',
        lines: [{ itemId: ITEM_ID, quantity: '10' }],
        conversionRate: '14250',
      },
    );

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          priceListId: 'list-1',
          currency: { in: ['USD', 'SYP'] },
          itemId: { in: [ITEM_ID] },
        },
      }),
    );
    expect(outcome).toMatchObject({
      ok: true,
      lines: [
        {
          itemId: ITEM_ID,
          quantity: '10',
          unitPrice: '0.95',
          lineTotal: '9.50',
        },
      ],
      subtotal: '9.50',
      total: '9.50',
    });
  });

  it('prices a SYP document from USD tiers with ROUND_HALF_UP', async () => {
    const { prisma, items } = depsWith([
      { itemId: ITEM_ID, currency: 'USD', minQty: '1', unitPrice: '1.25' },
    ]);

    const outcome = await priceDocumentLines(
      { prisma, items },
      {
        customer: { priceListId: 'list-1' },
        currency: 'SYP',
        lines: [{ itemId: ITEM_ID, quantity: '2' }],
        conversionRate: '14250',
      },
    );

    expect(outcome).toMatchObject({
      ok: true,
      lines: [{ unitPrice: '17813', lineTotal: '35626' }],
      total: '35626',
    });
  });

  it('prefers an explicit tier in the document currency over conversion', async () => {
    const { prisma, items } = depsWith([
      { itemId: ITEM_ID, currency: 'USD', minQty: '1', unitPrice: '12.5' },
      { itemId: ITEM_ID, currency: 'SYP', minQty: '1', unitPrice: '14250' },
    ]);

    const outcome = await priceDocumentLines(
      { prisma, items },
      {
        customer: { priceListId: 'list-1' },
        currency: 'USD',
        lines: [{ itemId: ITEM_ID, quantity: '1' }],
        conversionRate: '15000',
      },
    );

    expect(outcome).toMatchObject({
      ok: true,
      lines: [{ unitPrice: '12.5', lineTotal: '12.50' }],
    });
  });

  it('refuses a cross-currency line when no conversion rate is supplied', async () => {
    const { prisma, items } = depsWith([
      { itemId: ITEM_ID, currency: 'SYP', minQty: '1', unitPrice: '14250' },
    ]);

    const outcome = await priceDocumentLines(
      { prisma, items },
      {
        customer: { priceListId: 'list-1' },
        currency: 'USD',
        lines: [{ itemId: ITEM_ID, quantity: '1' }],
      },
    );

    expect(outcome).toEqual({ ok: false, reason: 'no_price' });
  });

  it('does not convert a third currency into a configured one', async () => {
    const { prisma, items } = depsWith([
      { itemId: ITEM_ID, currency: 'EUR', minQty: '1', unitPrice: '4' },
    ]);

    const outcome = await priceDocumentLines(
      { prisma, items },
      {
        customer: { priceListId: 'list-1' },
        currency: 'USD',
        lines: [{ itemId: ITEM_ID, quantity: '1' }],
        conversionRate: '14250',
      },
    );

    expect(outcome).toEqual({ ok: false, reason: 'no_price' });
  });
});
