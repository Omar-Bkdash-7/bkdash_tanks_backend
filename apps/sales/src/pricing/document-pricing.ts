import type { PrismaService } from '../prisma/prisma.service.js';
import { computeOrderTotals } from '../orders/order-totals.js';
import {
  convertPriceAmount,
  otherConfiguredCurrency,
} from './currency-conversion.js';
import type { OrderItemsResolver } from './order-items-resolver.js';
import { resolvePrice, type PriceTier } from './price-resolution.js';

/**
 * Pricing of one sales document's lines (docs/design/08-sales.md): orders
 * (M4.4) and direct invoices (M4.6) share it, because an invoice line and an
 * order line are the same promise at the same price.
 *
 * - an explicit `unitPrice` is the manual price the gateway admitted with
 *   `sales:override-price`; every other line is priced from the customer's
 *   list — or the default list when the customer has none — by the highest
 *   `minQty` the quantity reaches, in the document currency;
 * - an explicit tier in the document currency wins. When the item has no tier
 *   in that currency, a tier in the OTHER configured currency is converted
 *   with the gateway-injected current official `conversionRate` (base units
 *   per one secondary unit, ROUND_HALF_UP at the document currency's
 *   decimals). Without a rate the line has no price: the service never
 *   guesses;
 * - no applicable price is `no_price`, never a guessed zero;
 * - the item's SKU, name and unit are resolved from inventory and snapshotted
 *   on the line, so the document prints what it was sold as even after a
 *   rename.
 *
 * The arithmetic is `computeOrderTotals`: line totals rounded once at full
 * precision, document discount and delivery added after the sum.
 */
export interface DocumentLineInput {
  itemId: string;
  quantity: string;
  unitPrice?: string;
  discountAmount?: string;
}

export interface PricedDocumentLine {
  itemId: string;
  itemSku: string;
  itemName: string;
  unitCode: string;
  quantity: string;
  unitPrice: string;
  discountAmount: string;
  lineTotal: string;
}

export type DocumentPricingFailure =
  | 'unknown_item'
  | 'archived_item'
  | 'no_price'
  | 'invalid_line';

export type DocumentPricingOutcome =
  | {
      ok: true;
      lines: PricedDocumentLine[];
      subtotal: string;
      total: string;
    }
  | { ok: false; reason: DocumentPricingFailure };

export interface DocumentPricingInput {
  customer: { priceListId: string | null };
  currency: string;
  lines: readonly DocumentLineInput[];
  /**
   * The current official rate, BASE per one SECONDARY unit, injected by the
   * gateway from finance's rate. Used only to convert a price-list tier from
   * the other configured currency; a missing rate makes such a line
   * `no_price`.
   */
  conversionRate?: string;
  discountAmount?: string;
  deliveryFee?: string;
  taxAmount?: string;
}

export async function priceDocumentLines(
  deps: { prisma: PrismaService; items: OrderItemsResolver },
  input: DocumentPricingInput,
): Promise<DocumentPricingOutcome> {
  const snapshot = new Map<
    string,
    { itemId: string; sku: string; name: string; unitCode: string }
  >();
  for (const line of input.lines) {
    if (snapshot.has(line.itemId)) {
      continue;
    }
    const outcome = await deps.items.resolve(line.itemId);
    if (!outcome.ok) {
      return {
        ok: false,
        reason: outcome.reason === 'archived' ? 'archived_item' : 'unknown_item',
      };
    }
    snapshot.set(line.itemId, outcome.item);
  }

  const manual = input.lines.filter((line) => line.unitPrice !== undefined);
  let priceListId = input.customer.priceListId;
  if (priceListId === null && manual.length < input.lines.length) {
    const defaultList = await deps.prisma.priceList.findFirst({
      where: { isDefault: true },
      select: { id: true },
    });
    priceListId = defaultList?.id ?? null;
  }

  const priced = input.lines.filter((line) => line.unitPrice === undefined);
  if (priced.length > 0 && priceListId === null) {
    return { ok: false, reason: 'no_price' };
  }
  const otherCurrency = otherConfiguredCurrency(input.currency);
  const tiers: PriceTier[] =
    priced.length === 0 || priceListId === null
      ? []
      : (
          await deps.prisma.priceListItem.findMany({
            where: {
              priceListId,
              currency:
                otherCurrency === null
                  ? input.currency
                  : { in: [input.currency, otherCurrency] },
              itemId: { in: [...new Set(priced.map((line) => line.itemId))] },
            },
          })
        ).map((tier) => ({
          itemId: tier.itemId,
          currency: tier.currency,
          minQty: tier.minQty.toString(),
          unitPrice: tier.unitPrice.toString(),
        }));

  const unitPrices: string[] = [];
  for (const line of input.lines) {
    if (line.unitPrice !== undefined) {
      unitPrices.push(line.unitPrice);
      continue;
    }
    const resolved = resolvePrice(tiers, {
      itemId: line.itemId,
      currency: input.currency,
      quantity: line.quantity,
    });
    if (resolved !== null) {
      unitPrices.push(resolved.unitPrice);
      continue;
    }
    // No explicit tier in the document currency: convert the tier of the
    // other configured currency at the current official rate, or refuse.
    let converted: string | null = null;
    if (otherCurrency !== null) {
      const source = resolvePrice(tiers, {
        itemId: line.itemId,
        currency: otherCurrency,
        quantity: line.quantity,
      });
      if (source !== null) {
        converted = convertPriceAmount(
          source.unitPrice,
          otherCurrency,
          input.currency,
          input.conversionRate,
        );
      }
    }
    if (converted === null) {
      return { ok: false, reason: 'no_price' };
    }
    unitPrices.push(converted);
  }

  const totals = computeOrderTotals({
    currency: input.currency,
    lines: input.lines.map((line, index) => ({
      quantity: line.quantity,
      unitPrice: unitPrices[index] as string,
      ...(line.discountAmount === undefined
        ? {}
        : { discountAmount: line.discountAmount }),
    })),
    ...(input.discountAmount === undefined
      ? {}
      : { discountAmount: input.discountAmount }),
    ...(input.deliveryFee === undefined
      ? {}
      : { deliveryFee: input.deliveryFee }),
    ...(input.taxAmount === undefined ? {} : { taxAmount: input.taxAmount }),
  });
  if (totals === null) {
    return { ok: false, reason: 'invalid_line' };
  }

  return {
    ok: true,
    lines: input.lines.map((line, index) => {
      const item = snapshot.get(line.itemId);
      return {
        itemId: line.itemId,
        itemSku: item?.sku ?? '',
        itemName: item?.name ?? '',
        unitCode: item?.unitCode ?? '',
        quantity: line.quantity,
        unitPrice: unitPrices[index] as string,
        discountAmount: line.discountAmount ?? '0',
        lineTotal: totals.lineTotals[index] as string,
      };
    }),
    subtotal: totals.subtotal,
    total: totals.total,
  };
}
