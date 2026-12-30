import {
  SALES_INVOICE_CANCELLED_EVENT,
  SALES_INVOICE_SUBMITTED_EVENT,
  invoiceConfirmResponseSchema,
  makeEventEnvelope,
  salesInvoiceCancelResponseSchema,
  newEventId,
  type InvoiceConfirmMessage,
  type InvoiceConfirmResponse,
  type InvoiceCreateMessage,
  type InvoiceCreateResponse,
  type InvoiceGetMessage,
  type InvoiceGetResponse,
  type ContractInvoiceStatus,
  type InvoiceSnapshot,
  type InvoicesListMessage,
  type InvoicesListResponse,
  type SalesInvoiceCancelMessage,
  type SalesInvoiceCancelResponse,
} from '@bkdash/contracts';
import { businessDate, formatDocNo, nextDocNo } from '@bkdash/common';
import {
  claim,
  complete,
  discard,
  readLive,
  requestHash,
} from '@bkdash/idempotency';
import { Money, decimalOf, toBase } from '@bkdash/money';
import type { OutboxService } from '@bkdash/outbox';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { configuredCurrencies } from '../money/currencies.js';
import { computeOrderTotals } from '../orders/order-totals.js';
import {
  priceDocumentLines,
  type PricedDocumentLine,
} from '../pricing/document-pricing.js';
import type { OrderItemsResolver } from '../pricing/order-items-resolver.js';
import { recordStatus } from '../audit/status-history.js';
import {
  invoiceCancelledData,
  invoiceSubmittedData,
} from './invoice-event-data.js';

type InvoiceRow = Prisma.InvoiceGetPayload<{ include: { lines: true } }>;

/** One invoice line before it is written; an order line keeps its link. */
interface PendingLine extends PricedDocumentLine {
  orderLineId: string | null;
}

type ConfirmFailure = Extract<InvoiceConfirmResponse, { ok: false }>;

/** Thrown inside the confirmation transaction to roll it back with a reason. */
class Refusal extends Error {
  constructor(readonly failure: ConfirmFailure) {
    super(failure.reason);
  }
}

/** `sales.invoice.confirm` — one key per confirmation attempt. */
const CONFIRM_SCOPE = 'sales.invoices.confirm';

/** `sales.invoices.cancel` — one key per cancellation attempt (M4.9). */
const CANCEL_SCOPE = 'sales.invoices.cancel';
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1_000;

/**
 * Invoices of docs/design/08-sales.md (`invoices`, `invoice_lines`, rules 1
 * and 2) and flow 1 of 13-flows.md:
 *
 * - an invoice is written **direct** (lines priced exactly like an order's,
 *   M4.4) or **from an order**, whose remaining lines are copied with their
 *   prices and snapshots; `invoicedQty` only moves at confirmation, so a draft
 *   invoices nothing;
 * - the customer snapshot is the stored record, except for a `WALK_IN`
 *   customer, whose name and phone are typed per sale (08-sales.md);
 * - confirmation measures the customer's exposure in both currencies with the
 *   invoice's own `fxRate`, adds the invoices still in `CONFIRMING` (a debt
 *   whose ledger row arrives with M4.7.2) and this invoice's `totalBase`, and
 *   refuses `credit_limit_exceeded` unless the gateway admitted
 *   `sales:override-credit` (`overrideCredit`); a `WALK_IN` sale is cash at the
 *   counter, never credit, so its zero limit does not block it;
 * - a `DELIVERY` invoice starts `deliveryStatus = PENDING` (it becomes
 *   `DELIVERED` when the goods arrive); a pickup invoice is `NOT_REQUIRED`;
 * - confirmation is `DRAFT → CONFIRMING` with an `Idempotency-Key`: the local
 *   change, the `status_history` row and `sales.invoice.submitted.v1` commit
 *   together, and the same key replayed returns the stored answer instead of a
 *   second event (M4.7.1 answers the saga);
 * - a read with a `customerId` is a hard scope, exactly like an order's
 *   (M4.4): a foreign invoice is `not_found`.
 *
 * Authorization stays the gateway's (`sales:read`/`sales:write`,
 * `sales:override-price`, `sales:override-credit`); the service records the
 * actor and decides nothing about permissions.
 */
export class InvoiceService {
  private readonly prisma: PrismaService;
  private readonly outbox: OutboxService;
  private readonly items: OrderItemsResolver;
  private readonly timeZone: string;
  private readonly now: () => Date;

  constructor(deps: {
    prisma: PrismaService;
    outbox: OutboxService;
    items: OrderItemsResolver;
    /** `FACTORY_TIMEZONE`: the calendar a default invoice date comes from. */
    timeZone: string;
    now?: () => Date;
  }) {
    this.prisma = deps.prisma;
    this.outbox = deps.outbox;
    this.items = deps.items;
    this.timeZone = deps.timeZone;
    this.now = deps.now ?? (() => new Date());
  }

  async create(message: InvoiceCreateMessage): Promise<InvoiceCreateResponse> {
    const order =
      message.orderId === undefined
        ? null
        : await this.prisma.salesOrder.findUnique({
            where: { id: message.orderId },
            include: { lines: { orderBy: { lineNo: 'asc' } } },
          });
    if (message.orderId !== undefined && order === null) {
      return { ok: false, reason: 'unknown_order' };
    }
    if (
      order !== null &&
      message.customerId !== undefined &&
      message.customerId !== order.customerId
    ) {
      return { ok: false, reason: 'customer_mismatch' };
    }
    if (order !== null && message.lines !== undefined) {
      // An order invoice copies the order's lines; supplying both would let a
      // caller invoice quantities the order never sold.
      return { ok: false, reason: 'lines_not_allowed' };
    }

    const customerId = order?.customerId ?? message.customerId;
    if (customerId === undefined) {
      return { ok: false, reason: 'unknown_customer' };
    }
    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
    });
    if (customer === null) {
      return { ok: false, reason: 'unknown_customer' };
    }
    if (customer.status !== 'ACTIVE') {
      return { ok: false, reason: 'customer_inactive' };
    }

    const currencies = configuredCurrencies();
    if (currencies === null) {
      return { ok: false, reason: 'unsupported_currency' };
    }
    let currency: string;
    let fxRate: string;
    if (order !== null) {
      // The order quoted the customer in its own currency; an invoice in
      // another one would restate the debt.
      currency = order.currency;
      fxRate = order.fxRate.toString();
      if (
        (message.currency !== undefined && message.currency !== currency) ||
        (message.fxRate !== undefined &&
          !decimalOf(message.fxRate).eq(fxRate))
      ) {
        return { ok: false, reason: 'currency_mismatch' };
      }
      // INVOICED is allowed through so a second attempt answers
      // `nothing_to_invoice` (the order is fine, it is simply done) instead of
      // implying the order itself is unusable.
      if (
        order.status !== 'CONFIRMED' &&
        order.status !== 'PARTIALLY_INVOICED' &&
        order.status !== 'INVOICED'
      ) {
        return { ok: false, reason: 'order_not_invoiceable' };
      }
    } else {
      if (message.currency === undefined) {
        return { ok: false, reason: 'unsupported_currency' };
      }
      currency = message.currency;
      if (
        currency !== currencies.base &&
        currency !== currencies.secondary
      ) {
        return { ok: false, reason: 'unsupported_currency' };
      }
      if (currency === currencies.base) {
        fxRate = '1';
      } else {
        if (message.fxRate === undefined) {
          return { ok: false, reason: 'missing_fx_rate' };
        }
        fxRate = message.fxRate;
      }
    }

    const invoiceDate = businessDateOf(
      message.invoiceDate ?? businessDate(this.timeZone, this.now()),
    );
    const dueDate = resolveDueDate(
      invoiceDate,
      message.dueDate,
      customer.paymentTermsDays,
    );

    let lines: PendingLine[];
    let subtotal: string;
    let total: string;
    let deliveryMethod: 'PICKUP' | 'DELIVERY';
    let deliveryAddress: string | null;
    let deliveryFee: string;
    let discountAmount: string;
    let taxAmount: string;

    if (order !== null) {
      const remaining = order.lines
        .map((line) => ({
          line,
          quantity: decimalOf(line.quantity.toString()).minus(
            decimalOf(line.invoicedQty.toString()),
          ),
        }))
        .filter((entry) => entry.quantity.gt(0));
      if (remaining.length === 0) {
        return { ok: false, reason: 'nothing_to_invoice' };
      }

      const previousInvoices = await this.prisma.invoice.count({
        where: { orderId: order.id },
      });
      // The order's document-level amounts belong to the order as a whole:
      // delivery is billed once, and the discount and tax only when this
      // invoice covers everything the order promised.
      const coversWholeOrder =
        remaining.length === order.lines.length &&
        remaining.every((entry) =>
          entry.quantity.eq(decimalOf(entry.line.quantity.toString())),
        );
      discountAmount = coversWholeOrder
        ? order.discountAmount.toString()
        : '0';
      taxAmount = coversWholeOrder ? order.taxAmount.toString() : '0';
      deliveryFee =
        previousInvoices === 0 ? order.deliveryFee.toString() : '0';

      const totals = computeOrderTotals({
        currency,
        lines: remaining.map((entry) => ({
          quantity: entry.quantity.toString(),
          unitPrice: entry.line.unitPrice.toString(),
          discountAmount: prorateDiscount(
            entry.line.discountAmount.toString(),
            entry.quantity.toString(),
            entry.line.quantity.toString(),
          ),
        })),
        discountAmount,
        deliveryFee,
        taxAmount,
      });
      if (totals === null) {
        return { ok: false, reason: 'invalid_line' };
      }
      subtotal = totals.subtotal;
      total = totals.total;
      lines = remaining.map((entry, index) => ({
        orderLineId: entry.line.id,
        itemId: entry.line.itemId,
        itemSku: entry.line.itemSku,
        itemName: entry.line.itemName,
        unitCode: entry.line.unitCode,
        quantity: entry.quantity.toString(),
        unitPrice: entry.line.unitPrice.toString(),
        discountAmount: prorateDiscount(
          entry.line.discountAmount.toString(),
          entry.quantity.toString(),
          entry.line.quantity.toString(),
        ),
        lineTotal: totals.lineTotals[index] as string,
      }));
      deliveryMethod = order.deliveryMethod;
      deliveryAddress = order.deliveryAddress;
    } else {
      if (message.lines === undefined) {
        return { ok: false, reason: 'empty_invoice' };
      }
      const priced = await priceDocumentLines(
        { prisma: this.prisma, items: this.items },
        {
          customer,
          currency,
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
      lines = priced.lines.map((line) => ({ ...line, orderLineId: null }));
      subtotal = priced.subtotal;
      total = priced.total;
      deliveryMethod = message.deliveryMethod ?? 'PICKUP';
      deliveryAddress = message.deliveryAddress ?? null;
      deliveryFee = message.deliveryFee ?? '0';
      discountAmount = message.discountAmount ?? '0';
      taxAmount = message.taxAmount ?? '0';
    }

    const totalBase = toBase(
      new Money(total, currency),
      fxRate,
      currencies.base,
    ).toString();

    // A walk-in is typed on this sale; every other customer prints its record,
    // so correcting the record corrects future invoices (08-sales.md).
    const customerName =
      customer.type === 'WALK_IN'
        ? (message.customerName ?? customer.name)
        : customer.name;
    const customerPhone =
      customer.type === 'WALK_IN'
        ? (message.customerPhone ?? customer.phone)
        : customer.phone;

    const created = await this.prisma.$transaction(async (tx) => {
      const year = invoiceDate.getUTCFullYear();
      const invoiceNo = formatDocNo('INV', year, await nextDocNo(tx, 'INV', year));
      const invoice = await tx.invoice.create({
        data: {
          invoiceNo,
          ...(order === null ? {} : { orderId: order.id }),
          customerId: customer.id,
          customerName,
          customerPhone,
          currency,
          fxRate,
          invoiceDate,
          ...(dueDate === null ? {} : { dueDate }),
          deliveryMethod,
          // A delivered sale is a promise still to keep; a pickup one has no
          // delivery to track at all.
          deliveryStatus:
            deliveryMethod === 'DELIVERY' ? 'PENDING' : 'NOT_REQUIRED',
          ...(deliveryAddress === null ? {} : { deliveryAddress }),
          deliveryFee,
          subtotal,
          discountAmount,
          taxAmount,
          total,
          totalBase,
          ...(message.note === undefined ? {} : { note: message.note }),
          createdBy: message.actor.userId,
          updatedBy: message.actor.userId,
          lines: {
            create: lines.map((line, index) => ({
              lineNo: index + 1,
              ...(line.orderLineId === null
                ? {}
                : { orderLineId: line.orderLineId }),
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
        include: { lines: { orderBy: { lineNo: 'asc' } } },
      });

      await recordStatus(tx, {
        entityType: 'Invoice',
        entityId: invoice.id,
        fromStatus: null,
        toStatus: 'DRAFT',
        actorId: message.actor.userId,
      });
      return invoice;
    });

    return {
      ok: true,
      invoice: toSnapshot(created, costsVisibleOf(message.permissions)),
    };
  }

  async get(message: InvoiceGetMessage): Promise<InvoiceGetResponse> {
    const invoice = await this.prisma.invoice.findFirst({
      where: {
        id: message.invoiceId,
        ...(message.customerId === undefined
          ? {}
          : { customerId: message.customerId }),
      },
      include: { lines: { orderBy: { lineNo: 'asc' } } },
    });
    if (invoice === null) {
      return { ok: false, reason: 'not_found' };
    }
    return {
      ok: true,
      invoice: toSnapshot(invoice, costsVisibleOf(message.permissions)),
    };
  }

  async list(message: InvoicesListMessage): Promise<InvoicesListResponse> {
    const where: Prisma.InvoiceWhereInput = {
      ...(message.customerId === undefined
        ? {}
        : { customerId: message.customerId }),
      ...(message.orderId === undefined ? {} : { orderId: message.orderId }),
      ...(message.status === undefined ? {} : { status: message.status }),
      ...(message.paymentStatus === undefined
        ? {}
        : { paymentStatus: message.paymentStatus }),
      ...(message.search === undefined
        ? {}
        : {
            OR: [
              {
                invoiceNo: {
                  contains: message.search,
                  mode: 'insensitive',
                },
              },
              {
                customerName: {
                  contains: message.search,
                  mode: 'insensitive',
                },
              },
            ],
          }),
    };
    const [invoices, total] = await Promise.all([
      this.prisma.invoice.findMany({
        where,
        include: { lines: { orderBy: { lineNo: 'asc' } } },
        orderBy: [{ invoiceDate: 'desc' }, { invoiceNo: 'desc' }],
        take: message.limit,
        skip: message.offset,
      }),
      this.prisma.invoice.count({ where }),
    ]);
    return {
      ok: true,
      invoices: invoices.map((row) =>
        toSnapshot(row, costsVisibleOf(message.permissions)),
      ),
      total,
      limit: message.limit,
      offset: message.offset,
    };
  }

  /**
   * Confirms a draft with the same key replaying the same answer: the claim is
   * taken before anything is read, so a retried confirm never reaches the
   * status check and never writes a second `sales.invoice.submitted.v1`.
   */
  async confirm(
    message: InvoiceConfirmMessage,
  ): Promise<InvoiceConfirmResponse> {
    const key = message.idempotencyKey;
    const hash = requestHash('POST', CONFIRM_SCOPE, {
      invoiceId: message.invoiceId,
      overrideCredit: message.overrideCredit ?? false,
      expectedVersion: message.expectedVersion ?? null,
    });
    const owned = await claim(this.prisma, {
      scope: CONFIRM_SCOPE,
      key,
      requestHash: hash,
      expiresAt: new Date(Date.now() + IDEMPOTENCY_TTL_MS),
    });
    if (!owned) {
      const record = await readLive(this.prisma, CONFIRM_SCOPE, key);
      if (record === null) {
        return { ok: false, reason: 'request_in_progress' };
      }
      if (record.requestHash !== hash) {
        return { ok: false, reason: 'key_conflict' };
      }
      if (record.status === 'COMPLETED') {
        return invoiceConfirmResponseSchema.parse(record.responseBody);
      }
      return { ok: false, reason: 'request_in_progress' };
    }

    let response: InvoiceConfirmResponse;
    try {
      response = await this.confirmInvoice(message);
    } catch (error) {
      // A transport or programming failure is not an answer: release the key
      // so the same request may be retried.
      await discard(this.prisma, CONFIRM_SCOPE, key);
      throw error;
    }
    if (response.ok) {
      await complete(this.prisma, {
        scope: CONFIRM_SCOPE,
        key,
        requestHash: hash,
        responseCode: 200,
        responseBody: response,
      });
    } else {
      await discard(this.prisma, CONFIRM_SCOPE, key);
    }
    return response;
  }

  /**
   * Cancels a confirmed invoice (M4.9, 08-sales.md rule 4). The refusal
   * conditions come first: an active allocation or any return already holds a
   * claim on the document, and unwinding one underneath the other would leave
   * a payment allocated to a debt that no longer exists. The reversing entry,
   * the status and `sales.invoice.cancelled.v1` commit together, so inventory
   * only ever restocks an invoice sales has already cancelled.
   */
  async cancel(
    message: SalesInvoiceCancelMessage,
  ): Promise<SalesInvoiceCancelResponse> {
    const key = message.idempotencyKey;
    const hash = requestHash('POST', CANCEL_SCOPE, {
      invoiceId: message.invoiceId,
      reason: message.reason ?? null,
      expectedVersion: message.expectedVersion ?? null,
    });
    const owned = await claim(this.prisma, {
      scope: CANCEL_SCOPE,
      key,
      requestHash: hash,
      expiresAt: new Date(Date.now() + IDEMPOTENCY_TTL_MS),
    });
    if (!owned) {
      const record = await readLive(this.prisma, CANCEL_SCOPE, key);
      // The key's own states stay distinguishable (ADR-048's discipline): a
      // conflict is not a cancellation and an unfinished request is not either.
      if (record === null || record.status !== 'COMPLETED') {
        return { ok: false, reason: 'request_in_progress' };
      }
      if (record.requestHash !== hash) {
        return { ok: false, reason: 'key_conflict' };
      }
      return salesInvoiceCancelResponseSchema.parse(record.responseBody);
    }

    let response: SalesInvoiceCancelResponse;
    try {
      response = await this.cancelInvoice(message);
    } catch (error) {
      await discard(this.prisma, CANCEL_SCOPE, key);
      throw error;
    }
    if (response.ok) {
      await complete(this.prisma, {
        scope: CANCEL_SCOPE,
        key,
        requestHash: hash,
        responseCode: 200,
        responseBody: response,
      });
    } else {
      await discard(this.prisma, CANCEL_SCOPE, key);
    }
    return response;
  }

  private async cancelInvoice(
    message: SalesInvoiceCancelMessage,
  ): Promise<SalesInvoiceCancelResponse> {
    return this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRawUnsafe<
        Array<{ status: ContractInvoiceStatus; version: number }>
      >(
        'SELECT status, version FROM invoices WHERE id = $1::uuid FOR UPDATE',
        message.invoiceId,
      );
      const current = locked[0];
      if (current === undefined) {
        return { ok: false as const, reason: 'not_found' as const };
      }
      if (current.status !== 'CONFIRMED') {
        return { ok: false as const, reason: 'not_confirmed' as const };
      }
      if (
        message.expectedVersion !== undefined &&
        Number(current.version) !== message.expectedVersion
      ) {
        return { ok: false as const, reason: 'version_conflict' as const };
      }

      const allocations = await tx.paymentAllocation.count({
        where: { invoiceId: message.invoiceId, voidedAt: null },
      });
      if (allocations > 0) {
        return { ok: false as const, reason: 'payments_allocated' as const };
      }
      const returns = await tx.salesReturn.count({
        where: { invoiceId: message.invoiceId, status: { not: 'CANCELLED' } },
      });
      if (returns > 0) {
        return { ok: false as const, reason: 'returns_exist' as const };
      }

      const invoice = await tx.invoice.findUniqueOrThrow({
        where: { id: message.invoiceId },
        include: { lines: { orderBy: { lineNo: 'asc' } } },
      });
      const original = await tx.customerLedgerEntry.findUnique({
        where: { idempotencyKey: `SALES_INVOICE:${invoice.id}:INVOICE` },
        select: { id: true },
      });

      const cancelledAt = new Date();
      await tx.customerLedgerEntry.create({
        data: {
          customerId: invoice.customerId,
          currency: invoice.currency,
          amount: invoice.total.negated().toString(),
          fxRate: invoice.fxRate.toString(),
          baseAmount: invoice.totalBase.negated().toString(),
          entryType: 'INVOICE_CANCEL',
          sourceType: 'SALES_INVOICE',
          sourceId: invoice.id,
          reversalOfId: original?.id ?? null,
          // The debt and its reversal belong to one period: a cancellation
          // reaches back to the invoice's own business date.
          businessDate: invoice.invoiceDate,
          occurredAt: cancelledAt,
          createdBy: message.actor.userId,
          idempotencyKey: `SALES_INVOICE:${invoice.id}:CANCEL`,
        },
      });

      await tx.invoice.update({
        where: { id: invoice.id },
        data: {
          status: 'CANCELLED',
          cancelledAt,
          cancelledBy: message.actor.userId,
          cancelReason: message.reason ?? null,
          updatedBy: message.actor.userId,
          version: { increment: 1 },
        },
      });
      await recordStatus(tx, {
        entityType: 'Invoice',
        entityId: invoice.id,
        fromStatus: 'CONFIRMED',
        toStatus: 'CANCELLED',
        actorId: message.actor.userId,
        ...(message.reason === undefined ? {} : { reason: message.reason }),
      });

      await this.outbox.add(
        tx,
        makeEventEnvelope({
          type: SALES_INVOICE_CANCELLED_EVENT,
          version: 1,
          producer: 'sales',
          occurredAt: cancelledAt.toISOString(),
          correlationId: newEventId(),
          actor: { userId: message.actor.userId },
          data: invoiceCancelledData(invoice, message.reason ?? null),
        }),
        { aggregateType: 'Invoice', aggregateId: invoice.id },
      );

      const updated = await tx.invoice.findUniqueOrThrow({
        where: { id: invoice.id },
        include: { lines: { orderBy: { lineNo: 'asc' } } },
      });
      return {
        ok: true as const,
        invoice: toSnapshot(updated, costsVisibleOf(message.permissions)),
      };
    });
  }

  private async confirmInvoice(
    message: InvoiceConfirmMessage,
  ): Promise<InvoiceConfirmResponse> {
    try {
      const snapshot = await this.prisma.$transaction(async (tx) => {
        // Lock order: invoice, customer, order, order lines — the same order
        // M4.7.2 takes when it finalizes the saga, so the two never deadlock.
        const locked = await tx.$queryRawUnsafe<
          Array<{ status: ContractInvoiceStatus; version: number }>
        >(
          'SELECT status, version FROM invoices WHERE id = $1::uuid FOR UPDATE',
          message.invoiceId,
        );
        const current = locked[0];
        if (current === undefined) {
          throw new Refusal({ ok: false, reason: 'not_found' });
        }
        if (current.status !== 'DRAFT') {
          throw new Refusal({ ok: false, reason: 'not_draft' });
        }
        if (
          message.expectedVersion !== undefined &&
          Number(current.version) !== message.expectedVersion
        ) {
          throw new Refusal({ ok: false, reason: 'version_conflict' });
        }

        const invoice = await tx.invoice.findUniqueOrThrow({
          where: { id: message.invoiceId },
          include: { lines: { orderBy: { lineNo: 'asc' } } },
        });
        if (invoice.lines.length === 0) {
          throw new Refusal({ ok: false, reason: 'empty_invoice' });
        }
        const customer = await tx.customer.findUniqueOrThrow({
          where: { id: invoice.customerId },
        });
        if (customer.status !== 'ACTIVE') {
          throw new Refusal({ ok: false, reason: 'customer_inactive' });
        }

        // Rule 1. A walk-in pays at the counter: its record carries
        // `creditLimitBase = 0` to mean "never on account", not "refuse every
        // sale", so the exposure check applies to customers who run a balance.
        if (
          message.overrideCredit !== true &&
          customer.type !== 'WALK_IN' &&
          customer.creditLimitBase !== null
        ) {
          // The customer row is the exposure's serialization point: M4.7.2
          // writes the INVOICE ledger entry under the same lock.
          await tx.$queryRawUnsafe(
            'SELECT id FROM customers WHERE id = $1::uuid FOR UPDATE',
            customer.id,
          );
          const exposure = await this.exposureBase(
            tx,
            customer.id,
            invoice.fxRate.toString(),
            invoice.id,
          );
          const creditLimit = decimalOf(customer.creditLimitBase.toString());
          const after = decimalOf(exposure).plus(
            decimalOf(invoice.totalBase.toString()),
          );
          if (after.gt(creditLimit)) {
            throw new Refusal({
              ok: false,
              reason: 'credit_limit_exceeded',
              exposureBase: decimalOf(exposure).toFixed(2),
              creditLimitBase: creditLimit.toFixed(2),
              invoiceBase: decimalOf(invoice.totalBase.toString()).toFixed(2),
            });
          }
        }

        if (invoice.orderId !== null) {
          const orderId = invoice.orderId;
          const orderRows = await tx.$queryRawUnsafe<Array<{ status: string }>>(
            'SELECT status FROM sales_orders WHERE id = $1::uuid FOR UPDATE',
            orderId,
          );
          const order = orderRows[0];
          // INVOICED is allowed through: a draft created before the last
          // invoice was confirmed must learn why it cannot proceed
          // (`over_invoiced`), not be told the order is unusable.
          if (
            order === undefined ||
            (order.status !== 'CONFIRMED' &&
              order.status !== 'PARTIALLY_INVOICED' &&
              order.status !== 'INVOICED')
          ) {
            throw new Refusal({ ok: false, reason: 'order_not_confirmed' });
          }

          const orderLines = await tx.$queryRawUnsafe<
            Array<{ id: string; quantity: string; invoiced_qty: string }>
          >(
            `SELECT id, quantity::text AS quantity, invoiced_qty::text AS invoiced_qty
             FROM sales_order_lines WHERE order_id = $1::uuid ORDER BY id FOR UPDATE`,
            orderId,
          );
          const remaining = new Map(
            orderLines.map((row) => [
              row.id,
              decimalOf(row.quantity).minus(decimalOf(row.invoiced_qty)),
            ]),
          );
          for (const line of invoice.lines) {
            if (line.orderLineId === null) {
              continue;
            }
            const left = remaining.get(line.orderLineId);
            const asked = decimalOf(line.quantity.toString());
            if (left === undefined || left.lt(asked)) {
              throw new Refusal({ ok: false, reason: 'over_invoiced' });
            }
            remaining.set(line.orderLineId, left.minus(asked));
          }
          for (const line of invoice.lines) {
            if (line.orderLineId === null) {
              continue;
            }
            await tx.$executeRawUnsafe(
              `UPDATE sales_order_lines
               SET invoiced_qty = invoiced_qty + $2::numeric
               WHERE id = $1::uuid`,
              line.orderLineId,
              line.quantity.toString(),
            );
          }

          const openRows = await tx.$queryRawUnsafe<Array<{ open: number }>>(
            `SELECT COUNT(*)::int AS open FROM sales_order_lines
             WHERE order_id = $1::uuid AND invoiced_qty < quantity`,
            orderId,
          );
          const nextStatus =
            (openRows[0]?.open ?? 0) === 0 ? 'INVOICED' : 'PARTIALLY_INVOICED';
          if (nextStatus !== order.status) {
            await tx.salesOrder.update({
              where: { id: orderId },
              data: {
                status: nextStatus,
                updatedBy: message.actor.userId,
                version: { increment: 1 },
              },
            });
            await recordStatus(tx, {
              entityType: 'SalesOrder',
              entityId: orderId,
              fromStatus: order.status,
              toStatus: nextStatus,
              actorId: message.actor.userId,
            });
          }
        }

        const confirmedAt = new Date();
        await tx.invoice.update({
          where: { id: invoice.id },
          data: {
            status: 'CONFIRMING',
            confirmedAt,
            confirmedBy: message.actor.userId,
            updatedBy: message.actor.userId,
            version: { increment: 1 },
          },
        });
        await recordStatus(tx, {
          entityType: 'Invoice',
          entityId: invoice.id,
          fromStatus: 'DRAFT',
          toStatus: 'CONFIRMING',
          actorId: message.actor.userId,
        });

        await this.outbox.add(
          tx,
          makeEventEnvelope({
            type: SALES_INVOICE_SUBMITTED_EVENT,
            version: 1,
            producer: 'sales',
            occurredAt: confirmedAt.toISOString(),
            correlationId: newEventId(),
            actor: { userId: message.actor.userId },
            // Deterministic, so the M4.7.2 monitor's republish is identical
            // and inventory applies the movements once.
            data: invoiceSubmittedData(invoice),
          }),
          { aggregateType: 'Invoice', aggregateId: invoice.id },
        );

        const updated = await tx.invoice.findUniqueOrThrow({
          where: { id: invoice.id },
          include: { lines: { orderBy: { lineNo: 'asc' } } },
        });
        return toSnapshot(updated, costsVisibleOf(message.permissions));
      });
      return { ok: true, invoice: snapshot };
    } catch (error) {
      if (error instanceof Refusal) {
        return error.failure;
      }
      throw error;
    }
  }

  /**
   * The customer's exposure in base currency: every ledger balance, with the
   * secondary currency converted at **this invoice's** rate (rule 1), plus the
   * invoices still in `CONFIRMING`. Those are already debts — confirmation
   * moved them there — but their ledger row only arrives with the saga's reply
   * (M4.7.2), so leaving them out would let two simultaneous confirmations
   * each pass on the same headroom and spend it twice. The ledger stays
   * authoritative — `paidAmount` is only a cache (rule 8).
   */
  private async exposureBase(
    tx: Prisma.TransactionClient,
    customerId: string,
    fxRate: string,
    invoiceId: string,
  ): Promise<string> {
    const currencies = configuredCurrencies();
    if (currencies === null) {
      throw new Refusal({ ok: false, reason: 'unsupported_currency' });
    }
    const rows = await tx.$queryRawUnsafe<
      Array<{ currency: string; total: string }>
    >(
      `SELECT currency, COALESCE(SUM(amount), 0)::text AS total
       FROM customer_ledger_entries WHERE customer_id = $1::uuid
       GROUP BY currency`,
      customerId,
    );
    const pending = await tx.$queryRawUnsafe<Array<{ total: string }>>(
      `SELECT COALESCE(SUM(total_base), 0)::text AS total
       FROM invoices
       WHERE customer_id = $1::uuid AND status = 'CONFIRMING'
         AND id <> $2::uuid`,
      customerId,
      invoiceId,
    );
    let exposure = decimalOf(pending[0]?.total ?? '0');
    for (const row of rows) {
      const amount = decimalOf(row.total);
      if (row.currency === currencies.base) {
        exposure = exposure.plus(amount);
      } else if (row.currency === currencies.secondary) {
        exposure = exposure.plus(amount.times(decimalOf(fxRate)));
      } else {
        // A balance in a third currency cannot be valued at this invoice's
        // rate; refusing is safer than silently dropping it from the limit.
        throw new Refusal({ ok: false, reason: 'unsupported_currency' });
      }
    }
    return exposure.toString();
  }
}

function businessDateOf(value: string): Date {
  return new Date(`${value}T00:00:00Z`);
}

function dateOnly(value: Date | null): string | null {
  return value === null ? null : value.toISOString().slice(0, 10);
}

/**
 * A partial invoice keeps the same share of its order line's discount:
 * `discount × invoicedQty / orderedQty`, rounded to the document's cents.
 */
function prorateDiscount(
  discount: string,
  quantity: string,
  ordered: string,
): string {
  const orderedQty = decimalOf(ordered);
  if (orderedQty.lte(0)) {
    return '0';
  }
  return decimalOf(discount)
    .times(decimalOf(quantity))
    .dividedBy(orderedQty)
    .toDecimalPlaces(2)
    .toString();
}

function resolveDueDate(
  invoiceDate: Date,
  requested: string | undefined,
  paymentTermsDays: number | null,
): Date | null {
  if (requested !== undefined) {
    return businessDateOf(requested);
  }
  if (paymentTermsDays === null) {
    return null;
  }
  const due = new Date(invoiceDate.getTime());
  due.setUTCDate(due.getUTCDate() + paymentTermsDays);
  return due;
}

/** `costs:read` is the one claim that unlocks the cost fields (ADR-025). */
function costsVisibleOf(permissions: readonly string[] | undefined): boolean {
  return permissions?.includes('costs:read') ?? false;
}

function toSnapshot(
  invoice: InvoiceRow,
  costsVisible = true,
): InvoiceSnapshot {
  return {
    invoiceId: invoice.id,
    invoiceNo: invoice.invoiceNo,
    orderId: invoice.orderId,
    customerId: invoice.customerId,
    customerName: invoice.customerName,
    customerPhone: invoice.customerPhone,
    status: invoice.status,
    paymentStatus: invoice.paymentStatus,
    deliveryStatus: invoice.deliveryStatus,
    stockError: invoice.stockError,
    currency: invoice.currency,
    fxRate: invoice.fxRate.toString(),
    invoiceDate: invoice.invoiceDate.toISOString().slice(0, 10),
    dueDate: dateOnly(invoice.dueDate),
    deliveryMethod: invoice.deliveryMethod,
    deliveryAddress: invoice.deliveryAddress,
    deliveryFee: invoice.deliveryFee.toString(),
    deliveredAt: invoice.deliveredAt?.toISOString() ?? null,
    subtotal: invoice.subtotal.toString(),
    discountAmount: invoice.discountAmount.toString(),
    taxAmount: invoice.taxAmount.toString(),
    total: invoice.total.toString(),
    totalBase: invoice.totalBase.toString(),
    cogsBase: costsVisible ? (invoice.cogsBase?.toString() ?? null) : null,
    paidAmount: invoice.paidAmount.toString(),
    note: invoice.note,
    version: invoice.version,
    lines: invoice.lines.map((line) => ({
      lineId: line.id,
      orderLineId: line.orderLineId,
      lineNo: line.lineNo,
      itemId: line.itemId,
      itemSku: line.itemSku,
      itemName: line.itemName,
      unitCode: line.unitCode,
      quantity: line.quantity.toString(),
      unitPrice: line.unitPrice.toString(),
      discountAmount: line.discountAmount.toString(),
      lineTotal: line.lineTotal.toString(),
      unitCostBase: costsVisible
        ? (line.unitCostBase?.toString() ?? null)
        : null,
      returnedQty: line.returnedQty.toString(),
    })),
  };
}
