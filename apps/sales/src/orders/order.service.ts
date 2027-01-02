import {
  SALES_ORDER_CANCELLED_EVENT,
  SALES_ORDER_CONFIRMED_EVENT,
  SALES_ORDER_REQUESTED_EVENT,
  makeEventEnvelope,
  newEventId,
  orderCancelResponseSchema,
  orderConfirmResponseSchema,
  orderCreateResponseSchema,
  orderRejectResponseSchema,
  type OrderCancelMessage,
  type OrderCancelResponse,
  type OrderConfirmMessage,
  type OrderConfirmResponse,
  type OrderCreateMessage,
  type OrderCreateResponse,
  type OrderGetMessage,
  type OrderGetResponse,
  type OrderRejectMessage,
  type OrderRejectResponse,
  type OrderSnapshot,
  type OrdersListMessage,
  type OrdersListResponse,
} from '@bkdash/contracts';
import { businessDate, formatDocNo, nextDocNo } from '@bkdash/common';
import { claim, complete, discard, readLive, requestHash } from '@bkdash/idempotency';
import { Money, toBase } from '@bkdash/money';
import type { OutboxService } from '@bkdash/outbox';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { configuredCurrencies } from '../money/currencies.js';
import { priceDocumentLines } from '../pricing/document-pricing.js';
import type { OrderItemsResolver } from '../pricing/order-items-resolver.js';
import { recordStatus } from '../audit/status-history.js';

type OrderRow = Prisma.SalesOrderGetPayload<{
  include: {
    lines: true;
    customer: { select: { name: true; code: true; email: true } };
  };
}>;

/** The buyer's display fields travel with every order snapshot. */
const customerSelect = { select: { name: true, code: true, email: true } } as const;

/** One idempotency scope per order write; the key is the client's header. */
const CREATE_SCOPE = 'sales.orders.create';
const CONFIRM_SCOPE = 'sales.orders.confirm';
const CANCEL_SCOPE = 'sales.orders.cancel';
const REJECT_SCOPE = 'sales.orders.reject';
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1_000;

/**
 * Orders of docs/design/08-sales.md (`sales_orders`):
 *
 * - lines are priced from the customer's price list — or the default list
 *   when the customer has none — by the highest `minQty` the quantity reaches,
 *   and an explicit `unitPrice` is the manual price the gateway admitted with
 *   `sales:override-price`. No price and no manual price is `no_price`, never
 *   a guessed zero;
 * - a `CUSTOMER_APP` order starts `REQUESTED` and raises
 *   `sales.order.requested.v1` (staff are alerted); a `STAFF` order starts
 *   `DRAFT` and is confirmed by staff;
 * - every transition writes a `status_history` row, and confirmation and
 *   cancellation publish their events from the same transaction;
 * - a `customerId` in a read is a hard scope: a foreign order is
 *   `not_found`, so the gateway can hand a CUSTOMER caller their own id
 *   without ever exposing another customer's document (M4.11).
 *
 * Authorization stays the gateway's (`sales:read`/`sales:write`,
 * `sales:override-price`); the actor lands on the audit columns and the
 * history.
 */
export class OrderService {
  private readonly prisma: PrismaService;
  private readonly outbox: OutboxService;
  private readonly items: OrderItemsResolver;
  /** `FACTORY_TIMEZONE`: the calendar a default order date is taken from. */
  private readonly timeZone: string;
  private readonly now: () => Date;

  constructor(deps: {
    prisma: PrismaService;
    outbox: OutboxService;
    items: OrderItemsResolver;
    /** From the validated env — never assumed, never UTC-by-default. */
    timeZone: string;
    /** Test seam for "what day is it in the factory". */
    now?: () => Date;
  }) {
    this.prisma = deps.prisma;
    this.outbox = deps.outbox;
    this.items = deps.items;
    this.timeZone = deps.timeZone;
    this.now = deps.now ?? (() => new Date());
  }

  async create(message: OrderCreateMessage): Promise<OrderCreateResponse> {
    const { idempotencyKey, ...request } = message;
    return this.idempotent({
      key: idempotencyKey,
      scope: CREATE_SCOPE,
      request,
      responseCode: 201,
      replayed: (body) => orderCreateResponseSchema.parse(body),
      refused: (reason) => ({ ok: false, reason }),
      run: () => this.createOrder(message),
    });
  }

  private async createOrder(
    message: OrderCreateMessage,
  ): Promise<OrderCreateResponse> {
    const customer = await this.prisma.customer.findUnique({
      where: { id: message.customerId },
    });
    if (customer === null) {
      return { ok: false, reason: 'unknown_customer' };
    }
    if (customer.status !== 'ACTIVE') {
      return { ok: false, reason: 'customer_inactive' };
    }

    const currencies = configuredCurrencies();
    if (
      currencies === null ||
      (message.currency !== currencies.base &&
        message.currency !== currencies.secondary)
    ) {
      return { ok: false, reason: 'unsupported_currency' };
    }
    const fxRate =
      message.fxRate ??
      (message.currency === currencies.base ? '1' : undefined);
    if (fxRate === undefined) {
      return { ok: false, reason: 'missing_fx_rate' };
    }

    // Every item on the order must still exist in inventory, and the lines are
    // priced exactly like an invoice's (pricing/document-pricing.ts).
    const priced = await priceDocumentLines(
      { prisma: this.prisma, items: this.items },
      {
        customer,
        currency: message.currency,
        lines: message.lines,
        ...(message.conversionRate === undefined
          ? {}
          : { conversionRate: message.conversionRate }),
        ...(message.discountAmount === undefined
          ? {}
          : { discountAmount: message.discountAmount }),
        ...(message.deliveryFee === undefined
          ? {}
          : { deliveryFee: message.deliveryFee }),
        ...(message.taxAmount === undefined
          ? {}
          : { taxAmount: message.taxAmount }),
      },
    );
    if (!priced.ok) {
      return { ok: false, reason: priced.reason };
    }
    const totalBase = toBase(
      new Money(priced.total, message.currency),
      fxRate,
      currencies.base,
    ).toString();

    // Without an explicit date the order belongs to the factory's calendar
    // day: `new Date().toISOString().slice(0, 10)` is the UTC day, which in
    // Damascus (UTC+3) is still yesterday between midnight and 03:00.
    const orderDate = businessDateOf(
      message.orderDate ?? businessDate(this.timeZone, this.now()),
    );
    const status = message.source === 'CUSTOMER_APP' ? 'REQUESTED' : 'DRAFT';

    const created = await this.prisma.$transaction(async (tx) => {
      const year = orderDate.getUTCFullYear();
      const orderNo = formatDocNo('SO', year, await nextDocNo(tx, 'SO', year));
      const order = await tx.salesOrder.create({
        data: {
          orderNo,
          customerId: message.customerId,
          status,
          source: message.source,
          currency: message.currency,
          fxRate,
          orderDate,
          ...(message.requestedDeliveryDate === undefined
            ? {}
            : { requestedDeliveryDate: businessDateOf(message.requestedDeliveryDate) }),
          deliveryMethod: message.deliveryMethod,
          ...(message.deliveryAddress === undefined
            ? {}
            : { deliveryAddress: message.deliveryAddress }),
          ...(message.deliveryContactName === undefined
            ? {}
            : { deliveryContactName: message.deliveryContactName }),
          ...(message.deliveryContactPhone === undefined
            ? {}
            : { deliveryContactPhone: message.deliveryContactPhone }),
          deliveryFee: message.deliveryFee ?? '0',
          subtotal: priced.subtotal,
          discountAmount: message.discountAmount ?? '0',
          taxAmount: message.taxAmount ?? '0',
          total: priced.total,
          totalBase,
          ...(message.customerNote === undefined
            ? {}
            : { customerNote: message.customerNote }),
          ...(message.internalNote === undefined
            ? {}
            : { internalNote: message.internalNote }),
          createdBy: message.actor.userId,
          updatedBy: message.actor.userId,
          lines: {
            create: priced.lines.map((line, index) => ({
              lineNo: index + 1,
              itemId: line.itemId,
              itemSku: line.itemSku,
              itemName: line.itemName,
              unitCode: line.unitCode,
              quantity: line.quantity,
              unitPrice: line.unitPrice,
              discountAmount: line.discountAmount,
              lineTotal: line.lineTotal,
            })),
          },
        },
        include: { lines: true, customer: customerSelect },
      });

      await recordStatus(tx, {
        entityType: 'SalesOrder',
        entityId: order.id,
        fromStatus: null,
        toStatus: status,
        actorId: message.actor.userId,
      });

      if (status === 'REQUESTED') {
        await this.outbox.add(
          tx,
          makeEventEnvelope({
            type: SALES_ORDER_REQUESTED_EVENT,
            version: 1,
            producer: 'sales',
            occurredAt: new Date().toISOString(),
            correlationId: newEventId(),
            actor: { userId: message.actor.userId },
            data: {
              orderId: order.id,
              orderNo: order.orderNo,
              customerName: customer.name,
              total: order.total.toString(),
              currency: order.currency,
            },
          }),
          { aggregateType: 'SalesOrder', aggregateId: order.id },
        );
      }
      return order;
    });

    return { ok: true, order: toSnapshot(created) };
  }

  async get(message: OrderGetMessage): Promise<OrderGetResponse> {
    const order = await this.prisma.salesOrder.findFirst({
      where: {
        id: message.orderId,
        ...(message.customerId === undefined
          ? {}
          : { customerId: message.customerId }),
      },
      include: { lines: { orderBy: { lineNo: 'asc' } }, customer: customerSelect },
    });
    if (order === null) {
      return { ok: false, reason: 'not_found' };
    }
    return { ok: true, order: toSnapshot(order) };
  }

  async list(message: OrdersListMessage): Promise<OrdersListResponse> {
    const like = { contains: message.search, mode: 'insensitive' as const };
    const where: Prisma.SalesOrderWhereInput = {
      ...(message.customerId === undefined
        ? {}
        : { customerId: message.customerId }),
      ...(message.status === undefined ? {} : { status: message.status }),
      ...(message.source === undefined ? {} : { source: message.source }),
      ...(message.search === undefined
        ? {}
        : {
            OR: [
              { orderNo: like },
              { customerNote: like },
              { customer: { is: { name: like } } },
              { customer: { is: { code: like } } },
              { customer: { is: { phone: like } } },
              { customer: { is: { email: like } } },
            ],
          }),
    };
    const [orders, total] = await Promise.all([
      this.prisma.salesOrder.findMany({
        where,
        include: { lines: { orderBy: { lineNo: 'asc' } }, customer: customerSelect },
        orderBy: [{ orderDate: 'desc' }, { orderNo: 'desc' }],
        take: message.limit,
        skip: message.offset,
      }),
      this.prisma.salesOrder.count({ where }),
    ]);
    return {
      ok: true,
      orders: orders.map(toSnapshot),
      total,
      limit: message.limit,
      offset: message.offset,
    };
  }

  async confirm(
    message: OrderConfirmMessage,
  ): Promise<OrderConfirmResponse> {
    const { idempotencyKey, ...request } = message;
    return this.idempotent({
      key: idempotencyKey,
      scope: CONFIRM_SCOPE,
      request,
      responseCode: 200,
      replayed: (body) => orderConfirmResponseSchema.parse(body),
      refused: (reason) => ({ ok: false, reason }),
      run: () => this.confirmOrder(message),
    });
  }

  private async confirmOrder(
    message: OrderConfirmMessage,
  ): Promise<OrderConfirmResponse> {
    const order = await this.load(message.orderId);
    if (order === null) {
      return { ok: false, reason: 'not_found' };
    }
    if (order.status !== 'DRAFT' && order.status !== 'REQUESTED') {
      return { ok: false, reason: 'not_confirmable' };
    }
    if (order.lines.length === 0) {
      return { ok: false, reason: 'empty_order' };
    }
    const customer = await this.prisma.customer.findUnique({
      where: { id: order.customerId },
      select: { status: true, userId: true },
    });
    if (customer === null || customer.status !== 'ACTIVE') {
      return { ok: false, reason: 'customer_inactive' };
    }

    const confirmed = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.salesOrder.update({
        where: { id: order.id },
        data: {
          status: 'CONFIRMED',
          // The hold is inventory's answer (M4.5): PENDING until it arrives.
          reservationStatus: 'PENDING',
          confirmedAt: new Date(),
          confirmedBy: message.actor.userId,
          updatedBy: message.actor.userId,
          version: { increment: 1 },
        },
        include: { lines: { orderBy: { lineNo: 'asc' } }, customer: customerSelect },
      });
      await recordStatus(tx, {
        entityType: 'SalesOrder',
        entityId: updated.id,
        fromStatus: order.status,
        toStatus: 'CONFIRMED',
        actorId: message.actor.userId,
      });
      await this.outbox.add(
        tx,
        makeEventEnvelope({
          type: SALES_ORDER_CONFIRMED_EVENT,
          version: 1,
          producer: 'sales',
          occurredAt: new Date().toISOString(),
          correlationId: newEventId(),
          actor: { userId: message.actor.userId },
          data: {
            orderId: updated.id,
            customerId: updated.customerId,
            ...(customer.userId === null ? {} : { userId: customer.userId }),
            lines: updated.lines.map((line) => ({
              lineId: line.id,
              itemId: line.itemId,
              quantity: line.quantity.toString(),
            })),
          },
        }),
        { aggregateType: 'SalesOrder', aggregateId: updated.id },
      );
      return updated;
    });
    return { ok: true, order: toSnapshot(confirmed) };
  }

  async cancel(message: OrderCancelMessage): Promise<OrderCancelResponse> {
    const { idempotencyKey, ...request } = message;
    return this.idempotent({
      key: idempotencyKey,
      scope: CANCEL_SCOPE,
      request,
      responseCode: 200,
      replayed: (body) => orderCancelResponseSchema.parse(body),
      refused: (reason) => ({ ok: false, reason }),
      run: () => this.cancelOrder(message),
    });
  }

  private async cancelOrder(
    message: OrderCancelMessage,
  ): Promise<OrderCancelResponse> {
    const order = await this.load(message.orderId, message.customerId);
    if (order === null) {
      return { ok: false, reason: 'not_found' };
    }
    if (
      order.status !== 'DRAFT' &&
      order.status !== 'REQUESTED' &&
      order.status !== 'CONFIRMED'
    ) {
      return { ok: false, reason: 'not_cancellable' };
    }
    const wasConfirmed = order.status === 'CONFIRMED';
    const customer =
      wasConfirmed
        ? await this.prisma.customer.findUnique({
            where: { id: order.customerId },
            select: { userId: true },
          })
        : null;

    const cancelled = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.salesOrder.update({
        where: { id: order.id },
        data: {
          status: 'CANCELLED',
          cancelledAt: new Date(),
          cancelledBy: message.actor.userId,
          ...(message.reason === undefined
            ? {}
            : { cancelReason: message.reason }),
          updatedBy: message.actor.userId,
          version: { increment: 1 },
        },
        include: { lines: { orderBy: { lineNo: 'asc' } }, customer: customerSelect },
      });
      await recordStatus(tx, {
        entityType: 'SalesOrder',
        entityId: updated.id,
        fromStatus: order.status,
        toStatus: 'CANCELLED',
        actorId: message.actor.userId,
        ...(message.reason === undefined ? {} : { reason: message.reason }),
      });
      // Only a confirmed order holds stock, so only that transition tells
      // inventory to release it (M4.5); cancelling a draft is bookkeeping.
      if (wasConfirmed) {
        await this.outbox.add(
          tx,
          makeEventEnvelope({
            type: SALES_ORDER_CANCELLED_EVENT,
            version: 1,
            producer: 'sales',
            occurredAt: new Date().toISOString(),
            correlationId: newEventId(),
            actor: { userId: message.actor.userId },
            data: {
              orderId: updated.id,
              reason: message.reason ?? null,
              ...(customer?.userId
                ? { userId: customer.userId }
                : {}),
            },
          }),
          { aggregateType: 'SalesOrder', aggregateId: updated.id },
        );
      }
      return updated;
    });
    return { ok: true, order: toSnapshot(cancelled) };
  }

  async reject(message: OrderRejectMessage): Promise<OrderRejectResponse> {
    const { idempotencyKey, ...request } = message;
    return this.idempotent({
      key: idempotencyKey,
      scope: REJECT_SCOPE,
      request,
      responseCode: 200,
      replayed: (body) => orderRejectResponseSchema.parse(body),
      refused: (reason) => ({ ok: false, reason }),
      run: () => this.rejectOrder(message),
    });
  }

  private async rejectOrder(
    message: OrderRejectMessage,
  ): Promise<OrderRejectResponse> {
    const order = await this.load(message.orderId);
    if (order === null) {
      return { ok: false, reason: 'not_found' };
    }
    if (order.status !== 'REQUESTED') {
      return { ok: false, reason: 'not_rejectable' };
    }

    const rejected = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.salesOrder.update({
        where: { id: order.id },
        data: {
          status: 'REJECTED',
          rejectReason: message.reason,
          updatedBy: message.actor.userId,
          version: { increment: 1 },
        },
        include: { lines: { orderBy: { lineNo: 'asc' } }, customer: customerSelect },
      });
      await recordStatus(tx, {
        entityType: 'SalesOrder',
        entityId: updated.id,
        fromStatus: 'REQUESTED',
        toStatus: 'REJECTED',
        actorId: message.actor.userId,
        reason: message.reason,
      });
      return updated;
    });
    return { ok: true, order: toSnapshot(rejected) };
  }

  /**
   * Runs an order write behind an `Idempotency-Key` (16-libs.md, HTTP
   * idempotency; ADR-084). The claim is taken BEFORE the order is read, so a
   * retried confirm or cancel replays the first answer and never writes a
   * second `status_history` row or a second `sales.order.*` event.
   *
   * - no key: the caller did not ask for a replay guarantee, so the write runs
   *   exactly as it did before keys existed (an older client, or staff);
   * - same key + same body: the stored answer, re-validated against the same
   *   schema, is returned without reading the order again;
   * - same key + different body: `key_conflict` (409);
   * - same key while the first request is still running:
   *   `request_in_progress` (409) — retry the SAME key after a pause.
   *
   * A thrown failure (transport, programming) releases the key: it produced no
   * answer, so it must not poison the next attempt.
   */
  private async idempotent<T extends { ok: boolean }>(options: {
    key: string | undefined;
    scope: string;
    /** The client-visible request: the hash of "the same body". */
    request: unknown;
    /** HTTP status the success answer carries (201 for a create). */
    responseCode: number;
    replayed: (body: unknown) => T;
    refused: (reason: 'key_conflict' | 'request_in_progress') => T;
    run: () => Promise<T>;
  }): Promise<T> {
    if (options.key === undefined) {
      return options.run();
    }
    const hash = requestHash('POST', options.scope, options.request);
    const owned = await claim(this.prisma, {
      scope: options.scope,
      key: options.key,
      requestHash: hash,
      expiresAt: new Date(this.now().getTime() + IDEMPOTENCY_TTL_MS),
    });
    if (!owned) {
      const record = await readLive(this.prisma, options.scope, options.key);
      if (record === null || record.status !== 'COMPLETED') {
        return options.refused('request_in_progress');
      }
      if (record.requestHash !== hash) {
        return options.refused('key_conflict');
      }
      return options.replayed(record.responseBody);
    }

    let response: T;
    try {
      response = await options.run();
    } catch (error) {
      await discard(this.prisma, options.scope, options.key);
      throw error;
    }
    if (response.ok) {
      await complete(this.prisma, {
        scope: options.scope,
        key: options.key,
        requestHash: hash,
        responseCode: options.responseCode,
        responseBody: response,
      });
    } else {
      // A refusal is an answer to THIS request but not one to replay: the
      // client fixes what it can and retries the same key.
      await discard(this.prisma, options.scope, options.key);
    }
    return response;
  }

  /**
   * `customerId` is a hard scope, not a filter: a foreign order is `not_found`
   * (M4.11), which is what lets the gateway hand a CUSTOMER caller their own
   * session's id without ever exposing another customer's document.
   */
  private async load(
    orderId: string,
    customerId?: string,
  ): Promise<OrderRow | null> {
    return this.prisma.salesOrder.findFirst({
      where: {
        id: orderId,
        ...(customerId === undefined ? {} : { customerId }),
      },
      include: { lines: { orderBy: { lineNo: 'asc' } }, customer: customerSelect },
    });
  }
}

function businessDateOf(value: string): Date {
  return new Date(`${value}T00:00:00Z`);
}

function dateOnly(value: Date | null): string | null {
  return value === null ? null : value.toISOString().slice(0, 10);
}

function toSnapshot(order: OrderRow): OrderSnapshot {
  return {
    orderId: order.id,
    orderNo: order.orderNo,
    customerId: order.customerId,
    customerName: order.customer.name,
    customerCode: order.customer.code,
    customerEmail: order.customer.email,
    status: order.status,
    source: order.source,
    reservationStatus: order.reservationStatus,
    currency: order.currency,
    fxRate: order.fxRate.toString(),
    orderDate: order.orderDate.toISOString().slice(0, 10),
    requestedDeliveryDate: dateOnly(order.requestedDeliveryDate),
    deliveryMethod: order.deliveryMethod,
    deliveryAddress: order.deliveryAddress,
    deliveryContactName: order.deliveryContactName,
    deliveryContactPhone: order.deliveryContactPhone,
    deliveryFee: order.deliveryFee.toString(),
    subtotal: order.subtotal.toString(),
    discountAmount: order.discountAmount.toString(),
    taxAmount: order.taxAmount.toString(),
    total: order.total.toString(),
    totalBase: order.totalBase.toString(),
    customerNote: order.customerNote,
    internalNote: order.internalNote,
    rejectReason: order.rejectReason,
    version: order.version,
    lines: order.lines.map((line) => ({
      lineId: line.id,
      lineNo: line.lineNo,
      itemId: line.itemId,
      itemSku: line.itemSku,
      itemName: line.itemName,
      unitCode: line.unitCode,
      quantity: line.quantity.toString(),
      unitPrice: line.unitPrice.toString(),
      discountAmount: line.discountAmount.toString(),
      lineTotal: line.lineTotal.toString(),
      invoicedQty: line.invoicedQty.toString(),
    })),
  };
}
