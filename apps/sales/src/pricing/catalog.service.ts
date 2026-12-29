import type { CatalogItem, CatalogItemsMessage, CatalogItemsResponse } from '@bkdash/contracts';
import { configuredCurrencies } from '../money/currencies.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';

type PriceListItemRow = Prisma.PriceListItemGetPayload<object>;

/**
 * The customer's catalog (M4.11): the SKUs of their price list, with every
 * tier of every SKU.
 *
 * - The list is the customer's own, or the default one when it has none — the
 *   same rule the order and invoice pricing use (08-sales.md rule 1), so the
 *   catalog cannot advertise a price the order would refuse;
 * - an item appears ONCE, with its tiers, because the app picks the tier from
 *   the quantity the customer chooses; `unitPrice` is the lowest tier (one
 *   unit);
 * - a currency switch never hides an item: when the requested currency has no
 *   price row for an item, the item keeps its price in the deployment's base
 *   currency (or its first priced currency) and stays visible;
 * - availability is NOT here. Stock lives in inventory (05-inventory.md), and
 *   the gateway joins the two answers when it serves `/v1/me/catalog`
 *   (ADR-057). A balance copied into sales would be a second ledger wearing a
 *   catalog's name;
 * - the rows are bounded before grouping: a price list is master data, not a
 *   stream, and the bound turns a pathological list into a slow answer instead
 *   of an unbounded read. An unfiltered read takes 5000 rows; a currency read
 *   takes 10000 so its requested and fallback currencies (the two-currency
 *   model) keep the same 5000-row-per-currency ceiling as before the fallback.
 */
export class CatalogService {
  private readonly prisma: PrismaService;

  constructor(options: { prisma: PrismaService }) {
    this.prisma = options.prisma;
  }

  async items(message: CatalogItemsMessage): Promise<CatalogItemsResponse> {
    const customer = await this.prisma.customer.findUnique({
      where: { id: message.customerId },
      select: { id: true, priceListId: true },
    });
    if (customer === null) {
      return { ok: false, reason: 'customer_not_found' };
    }

    const own =
      customer.priceListId === null
        ? null
        : await this.prisma.priceList.findFirst({
            where: { id: customer.priceListId, isActive: true },
            select: { id: true, code: true },
          });
    const list =
      own ??
      (await this.prisma.priceList.findFirst({
        where: { isDefault: true, isActive: true },
        select: { id: true, code: true },
      }));
    if (list === null) {
      return { ok: false, reason: 'no_price_list' };
    }

    const rows = await this.prisma.priceListItem.findMany({
      where: {
        priceListId: list.id,
        ...(message.search === undefined
          ? {}
          : {
              OR: [
                {
                  itemSku: { contains: message.search, mode: 'insensitive' },
                },
                {
                  itemName: { contains: message.search, mode: 'insensitive' },
                },
              ],
            }),
      },
      // Grouped by item in the loop below, so the order has to put an item's
      // tiers together — and ascending, so the first one seen is its floor.
      orderBy: [{ itemName: 'asc' }, { itemSku: 'asc' }, { currency: 'asc' }, { minQty: 'asc' }],
      take: message.currency === undefined ? 5_000 : 10_000,
    });

    const items =
      message.currency === undefined
        ? this.groupByItemAndCurrency(rows)
        : this.groupByItemForCurrency(rows, message.currency);
    return {
      ok: true,
      customerId: customer.id,
      priceListId: list.id,
      priceListCode: list.code,
      items: items.slice(message.offset, message.offset + message.limit),
      total: items.length,
      limit: message.limit,
      offset: message.offset,
    };
  }

  private groupByItemAndCurrency(rows: readonly PriceListItemRow[]): CatalogItem[] {
    const byItem = new Map<string, CatalogItem>();
    for (const row of rows) {
      const key = `${row.itemId}:${row.currency}`;
      const tier = { minQty: row.minQty.toString(), unitPrice: row.unitPrice.toString() };
      const existing = byItem.get(key);
      if (existing === undefined) {
        byItem.set(key, {
          itemId: row.itemId,
          itemSku: row.itemSku,
          itemName: row.itemName,
          currency: row.currency,
          unitPrice: tier.unitPrice,
          tiers: [tier],
        });
      } else {
        existing.tiers.push(tier);
      }
    }
    return [...byItem.values()];
  }

  /**
   * One entry per item in the requested currency; an item not priced in that
   * currency keeps its base-currency row (or its first priced currency) so a
   * currency switch cannot hide it.
   */
  private groupByItemForCurrency(rows: readonly PriceListItemRow[], wanted: string): CatalogItem[] {
    const byItemId = new Map<string, PriceListItemRow[]>();
    for (const row of rows) {
      const group = byItemId.get(row.itemId);
      if (group === undefined) {
        byItemId.set(row.itemId, [row]);
      } else {
        group.push(row);
      }
    }

    const base = configuredCurrencies()?.base;
    const items: CatalogItem[] = [];
    for (const itemRows of byItemId.values()) {
      const chosen =
        itemRows.find((row) => row.currency === wanted)?.currency ??
        (base === undefined
          ? undefined
          : itemRows.find((row) => row.currency === base)?.currency) ??
        itemRows[0]!.currency;
      const matching = itemRows.filter((row) => row.currency === chosen);
      const tiers = matching.map((row) => ({
        minQty: row.minQty.toString(),
        unitPrice: row.unitPrice.toString(),
      }));
      const first = matching[0]!;
      items.push({
        itemId: first.itemId,
        itemSku: first.itemSku,
        itemName: first.itemName,
        currency: chosen,
        unitPrice: tiers[0]!.unitPrice,
        tiers,
      });
    }
    return items;
  }
}
