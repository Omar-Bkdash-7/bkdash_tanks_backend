import type { CatalogItemsMessage } from '@bkdash/contracts';
import { configureMoney } from '@bkdash/money';
import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../prisma/prisma.service.js';
import { CatalogService } from './catalog.service.js';

configureMoney({
  base: { code: 'SYP', decimals: 0 },
  secondary: { code: 'USD', decimals: 2 },
});

const CUSTOMER_ID = '0190f0aa-0000-7000-8000-0000000000c1';
const ITEM_1 = '0190f0aa-0000-7000-8000-0000000000d1';
const ITEM_2 = '0190f0aa-0000-7000-8000-0000000000d2';
const ITEM_3 = '0190f0aa-0000-7000-8000-0000000000d3';

interface TestPriceRow {
  id: string;
  priceListId: string;
  itemId: string;
  itemSku: string;
  itemName: string;
  currency: string;
  minQty: string;
  unitPrice: string;
}

let rowSequence = 0;

function priceRow(input: {
  itemId?: string;
  itemSku?: string;
  itemName?: string;
  currency: string;
  minQty: string;
  unitPrice: string;
}): TestPriceRow {
  rowSequence += 1;
  return {
    id: `row-${rowSequence}`,
    priceListId: 'list-1',
    itemId: input.itemId ?? ITEM_1,
    itemSku: input.itemSku ?? 'CEM-50',
    itemName: input.itemName ?? 'Cement 50 kg',
    currency: input.currency,
    minQty: input.minQty,
    unitPrice: input.unitPrice,
  };
}

function serviceWith(rows: readonly TestPriceRow[]): {
  service: CatalogService;
  findMany: ReturnType<typeof vi.fn>;
} {
  const findMany = vi.fn(async () => rows);
  const prisma = {
    customer: {
      findUnique: vi.fn(async () => ({ id: CUSTOMER_ID, priceListId: 'list-1' })),
    },
    priceList: {
      findFirst: vi.fn(async () => ({ id: 'list-1', code: 'LIST-1' })),
    },
    priceListItem: { findMany },
  } as unknown as PrismaService;
  return { service: new CatalogService({ prisma }), findMany };
}

function message(overrides: Partial<CatalogItemsMessage> = {}): CatalogItemsMessage {
  return {
    customerId: CUSTOMER_ID,
    limit: 100,
    offset: 0,
    ...overrides,
  };
}

describe('CatalogService', () => {
  it('chooses the requested currency and its tiers when an item is priced in several', async () => {
    const { service, findMany } = serviceWith([
      priceRow({ currency: 'SYP', minQty: '1', unitPrice: '9000' }),
      priceRow({ currency: 'USD', minQty: '1', unitPrice: '12.5' }),
      priceRow({ currency: 'USD', minQty: '10', unitPrice: '11' }),
    ]);

    const response = await service.items(message({ currency: 'USD' }));

    expect(response).toMatchObject({
      ok: true,
      priceListId: 'list-1',
      priceListCode: 'LIST-1',
      total: 1,
      items: [
        {
          itemId: ITEM_1,
          currency: 'USD',
          unitPrice: '12.5',
          tiers: [
            { minQty: '1', unitPrice: '12.5' },
            { minQty: '10', unitPrice: '11' },
          ],
        },
      ],
    });
    // The currency is preferred, not a DB filter: fallback rows must be read.
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { priceListId: 'list-1' },
        take: 10_000,
      }),
    );
  });

  it('falls back to the base currency before another priced currency', async () => {
    const { service } = serviceWith([
      // Cement is priced only in SYP, the configured base currency.
      priceRow({
        itemId: ITEM_1,
        itemSku: 'CEM-50',
        itemName: 'Cement 50 kg',
        currency: 'SYP',
        minQty: '1',
        unitPrice: '9000',
      }),
      priceRow({
        itemId: ITEM_1,
        itemSku: 'CEM-50',
        itemName: 'Cement 50 kg',
        currency: 'SYP',
        minQty: '10',
        unitPrice: '8500',
      }),
      // Paint has a USD row, so no fallback is needed.
      priceRow({
        itemId: ITEM_2,
        itemSku: 'PAINT-1',
        itemName: 'Paint',
        currency: 'SYP',
        minQty: '1',
        unitPrice: '500',
      }),
      priceRow({
        itemId: ITEM_2,
        itemSku: 'PAINT-1',
        itemName: 'Paint',
        currency: 'USD',
        minQty: '1',
        unitPrice: '2.5',
      }),
      // Steel has EUR and SYP rows: the base currency wins over EUR even
      // though EUR sorts first.
      priceRow({
        itemId: ITEM_3,
        itemSku: 'STEEL-1',
        itemName: 'Steel',
        currency: 'EUR',
        minQty: '1',
        unitPrice: '4',
      }),
      priceRow({
        itemId: ITEM_3,
        itemSku: 'STEEL-1',
        itemName: 'Steel',
        currency: 'SYP',
        minQty: '1',
        unitPrice: '12000',
      }),
    ]);

    const response = await service.items(message({ currency: 'USD' }));

    expect(response.ok).toBe(true);
    if (!response.ok) return;
    expect(
      response.items.map((item) => ({
        id: item.itemId,
        currency: item.currency,
        unitPrice: item.unitPrice,
        tiers: item.tiers,
      })),
    ).toEqual([
      {
        id: ITEM_1,
        currency: 'SYP',
        unitPrice: '9000',
        tiers: [
          { minQty: '1', unitPrice: '9000' },
          { minQty: '10', unitPrice: '8500' },
        ],
      },
      {
        id: ITEM_2,
        currency: 'USD',
        unitPrice: '2.5',
        tiers: [{ minQty: '1', unitPrice: '2.5' }],
      },
      {
        id: ITEM_3,
        currency: 'SYP',
        unitPrice: '12000',
        tiers: [{ minQty: '1', unitPrice: '12000' }],
      },
    ]);
  });

  it('falls back to the first priced currency when neither requested nor base is priced', async () => {
    const { service } = serviceWith([
      priceRow({
        currency: 'EUR',
        minQty: '1',
        unitPrice: '4',
      }),
      priceRow({
        currency: 'EUR',
        minQty: '10',
        unitPrice: '3.5',
      }),
      priceRow({
        currency: 'GBP',
        minQty: '1',
        unitPrice: '3.2',
      }),
    ]);

    const response = await service.items(message({ currency: 'USD' }));

    expect(response.ok).toBe(true);
    if (!response.ok) return;
    expect(response.items).toHaveLength(1);
    expect(response.items[0]).toMatchObject({
      currency: 'EUR',
      unitPrice: '4',
      tiers: [
        { minQty: '1', unitPrice: '4' },
        { minQty: '10', unitPrice: '3.5' },
      ],
    });
  });

  it('returns one row per item and currency when no currency is requested', async () => {
    const { service, findMany } = serviceWith([
      priceRow({ currency: 'SYP', minQty: '1', unitPrice: '9000' }),
      priceRow({ currency: 'USD', minQty: '1', unitPrice: '12.5' }),
    ]);

    const response = await service.items(message());

    expect(response.ok).toBe(true);
    if (!response.ok) return;
    expect(
      response.items.map((item) => ({ currency: item.currency, unitPrice: item.unitPrice })),
    ).toEqual([
      { currency: 'SYP', unitPrice: '9000' },
      { currency: 'USD', unitPrice: '12.5' },
    ]);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 5_000 }));
  });

  it('paginates grouped items and reports the total before slicing', async () => {
    const { service } = serviceWith([
      priceRow({
        itemId: ITEM_1,
        itemSku: 'A',
        itemName: 'Alpha',
        currency: 'USD',
        minQty: '1',
        unitPrice: '1',
      }),
      priceRow({
        itemId: ITEM_2,
        itemSku: 'B',
        itemName: 'Beta',
        currency: 'SYP',
        minQty: '1',
        unitPrice: '9000',
      }),
    ]);

    const response = await service.items(message({ currency: 'USD', limit: 1, offset: 1 }));

    expect(response.ok).toBe(true);
    if (!response.ok) return;
    expect(response.total).toBe(2);
    expect(response.items).toHaveLength(1);
    expect(response.items[0].itemId).toBe(ITEM_2);
    expect(response.items[0].currency).toBe('SYP');
  });
});
