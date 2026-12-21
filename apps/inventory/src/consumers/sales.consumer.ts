import {
  INVENTORY_MOVEMENTS_APPLIED_EVENT,
  INVENTORY_MOVEMENTS_REJECTED_EVENT,
  INVENTORY_RESERVATION_APPLIED_EVENT,
  INVENTORY_RESERVATION_REJECTED_EVENT,
  SALES_INVOICE_CANCELLED_EVENT,
  SALES_INVOICE_SUBMITTED_EVENT,
  SALES_ORDER_CANCELLED_EVENT,
  SALES_ORDER_CONFIRMED_EVENT,
  SALES_RETURN_CONFIRMED_EVENT,
  makeEventEnvelope,
  salesInvoiceCancelledDataSchema,
  salesInvoiceSubmittedDataSchema,
  salesOrderCancelledDataSchema,
  salesOrderConfirmedDataSchema,
  salesReturnConfirmedDataSchema,
  type EventEnvelope,
} from '@bkdash/contracts';
import { decimalOf } from '@bkdash/money';
import { IdempotentConsumer } from '@bkdash/outbox';
import type { OutboxService, RawSqlClient } from '@bkdash/outbox';
import { Decimal } from 'decimal.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import {
  InvoiceIssueService,
  SALE_SOURCE_TYPE,
} from '../stock/invoice-issue.service.js';
import { ReservationsService } from '../stock/reservations.service.js';
import {
  StockEngine,
  idempotencyKeyOf,
  type StockMovementRequest,
} from '../stock/stock-engine.js';

/**
 * The queue pair of the sales side (12-events `<consumer>.<producer>`).
 * `inventory.procurement` and `inventory.production` already exist; sales gets
 * its own queue so a backlog of one producer never delays another.
 */
export const INVENTORY_SALES_QUEUE = 'inventory.sales';
export const INVENTORY_SALES_DLQ = 'inventory.sales.dlq';

/**
 * The consumer of every sales event that touches stock — M4.5's orders and
 * M4.7.1's invoices, on the one `inventory.sales` queue (12-events.md gives a
 * queue per (consumer, producer) pair, so both families must share a consumer:
 * two competing consumers on one queue would each drop the other's patterns).
 *
 * - `sales.order.confirmed.v1` → an all-or-nothing hold on `available =
 *   on_hand - reserved`, then `inventory.reservation-applied.v1`, or
 *   `inventory.reservation-rejected.v1` with a reason per short item;
 * - `sales.order.cancelled.v1` → the remaining hold is released and the
 *   reservation rows complete;
 * - `sales.invoice.submitted.v1` → the sale is issued (M4.7.1): the order's
 *   hold is consumed, `SALE` movements are written at the current average,
 *   then `inventory.movements-applied.v1` with the costs, or
 *   `inventory.movements-rejected.v1` with the short items;
 * - `sales.invoice.cancelled.v1` → every `SALE` the invoice wrote is reversed
 *   through `reversalOfId`, which puts the goods back at the exact cost they
 *   left at (M4.9);
 * - `sales.return.confirmed.v1` → the `RESTOCK` lines of a return go back in
 *   as `SALE_RETURN` movements at the invoice line's cost (M4.9). A `SCRAP`
 *   line moved nothing, so it raises nothing.
 *
 * A shortage is a BUSINESS answer, not a failure: the message is acked with
 * the rejection event written, because retrying the same event would find the
 * same balance. `processed_messages` makes a redelivery a no-op; the
 * reservation key (`SALES_ORDER:{orderId}:{lineId}:1`) and the movement key
 * (`SALES_INVOICE:{invoiceId}:{lineId}:1`) make a NEW event id carrying the
 * same document a no-op too.
 */
export class SalesConsumer extends IdempotentConsumer {
  private readonly reservations: ReservationsService;
  private readonly invoices: InvoiceIssueService;
  private readonly outbox: OutboxService;
  private readonly engine: StockEngine;

  constructor(
    channel: import('amqplib').ConfirmChannel,
    options: {
      client: PrismaService;
      outbox: OutboxService;
      reservations?: ReservationsService;
      invoices?: InvoiceIssueService;
      engine?: StockEngine;
      prefetch?: number;
    },
  ) {
    super(channel, INVENTORY_SALES_QUEUE, INVENTORY_SALES_DLQ, {
      consumerName: 'inventory-sales-order',
      client: options.client,
      prefetch: options.prefetch,
    });
    this.reservations = options.reservations ?? new ReservationsService();
    this.invoices = options.invoices ?? new InvoiceIssueService();
    this.engine = options.engine ?? new StockEngine();
    this.outbox = options.outbox;
  }

  protected async apply(
    tx: RawSqlClient,
    envelope: EventEnvelope,
  ): Promise<void> {
    const client = tx as unknown as Prisma.TransactionClient;

    if (envelope.type === SALES_ORDER_CONFIRMED_EVENT) {
      await this.applyConfirmed(client, envelope);
      return;
    }
    if (envelope.type === SALES_ORDER_CANCELLED_EVENT) {
      const data = salesOrderCancelledDataSchema.parse(envelope.data);
      await this.reservations.release(client, data.orderId);
      return;
    }
    if (envelope.type === SALES_INVOICE_SUBMITTED_EVENT) {
      await this.applyInvoice(client, envelope);
      return;
    }
    if (envelope.type === SALES_INVOICE_CANCELLED_EVENT) {
      await this.applyInvoiceCancelled(client, envelope);
      return;
    }
    if (envelope.type === SALES_RETURN_CONFIRMED_EVENT) {
      await this.applyReturn(client, envelope);
      return;
    }
  }

  /**
   * M4.9: cancelling an invoice gives the goods back. The reversal is derived
   * from the ledger — only `reversalOfId` is passed, so the type, the sign and
   * the cost are the original `SALE`'s own (05-inventory.md: a reversal has
   * the same type with the opposite sign), never a caller's arithmetic.
   * Nothing is answered: sales already committed the cancellation, and there is
   * no saga waiting for a reply.
   */
  private async applyInvoiceCancelled(
    tx: Prisma.TransactionClient,
    envelope: EventEnvelope,
  ): Promise<void> {
    const data = salesInvoiceCancelledDataSchema.parse(envelope.data);
    const originals = await tx.$queryRawUnsafe<
      Array<{ id: string; item_id: string; source_line_id: string | null }>
    >(
      `SELECT id, item_id, source_line_id
         FROM stock_movements
        WHERE source_type = '${SALE_SOURCE_TYPE}'
          AND source_id = $1::uuid
          AND reversal_of_id IS NULL
        ORDER BY id`,
      data.invoiceId,
    );
    if (originals.length === 0) {
      return; // The invoice never moved stock; there is nothing to give back.
    }

    const requests: StockMovementRequest[] = originals.map((original) => ({
      itemId: original.item_id,
      // Ignored by the engine on a reversal; the original's type wins.
      type: 'SALE',
      sourceType: SALE_SOURCE_TYPE,
      sourceId: data.invoiceId,
      sourceLineId: original.source_line_id,
      seq: 1,
      businessDate: data.businessDate,
      createdBy: envelope.actor.userId ?? null,
      reversalOfId: original.id,
    }));
    await this.engine.apply(tx, requests);
  }

  /**
   * M4.9: a confirmed return restocks its `RESTOCK` lines only, at the cost the
   * invoice line carried. `SCRAP` lines are in the event because finance needs
   * them for the credit; they move no stock and raise no movement.
   */
  private async applyReturn(
    tx: Prisma.TransactionClient,
    envelope: EventEnvelope,
  ): Promise<void> {
    const data = salesReturnConfirmedDataSchema.parse(envelope.data);
    const restock = data.lines.filter(
      (line) => line.condition === 'RESTOCK' && line.unitCostBase !== null,
    );
    if (restock.length === 0) {
      return;
    }

    const lineOfKey = new Map<string, string>();
    const requests: StockMovementRequest[] = restock.map((line) => {
      const movement: StockMovementRequest = {
        itemId: line.itemId,
        type: 'SALE_RETURN',
        quantity: line.quantity,
        unitCostBase: line.unitCostBase ?? '0',
        sourceType: 'SALES_RETURN',
        sourceId: data.returnId,
        sourceLineId: line.lineId,
        seq: 1,
        businessDate: data.businessDate,
        createdBy: envelope.actor.userId ?? null,
      };
      lineOfKey.set(idempotencyKeyOf(movement), line.lineId);
      return movement;
    });
    const result = await this.engine.apply(tx, requests);

    if (result.applied.length === 0) {
      // Every movement already existed under the same key: a redelivery under a
      // new event id, or M4.9.1's retry of a return whose answer was lost after
      // the goods moved. Nothing moves again, but the answer still comes back
      // from the ledger — the retry screen must not be answered with silence
      // for work that is already done (the invoice saga's rule, above).
      await this.answerFromLedger(tx, envelope, data.returnId);
      return;
    }

    const total = result.applied.reduce(
      (sum, line) => sum.plus(decimalOf(line.valueBase)),
      new Decimal(0),
    );
    await this.outbox.add(
      tx,
      makeEventEnvelope({
        type: INVENTORY_MOVEMENTS_APPLIED_EVENT,
        version: 1,
        producer: 'inventory',
        occurredAt: new Date().toISOString(),
        correlationId: envelope.correlationId,
        causationId: envelope.id,
        actor: {},
        data: {
          sourceType: 'SALES_RETURN',
          sourceId: data.returnId,
          lines: result.applied.map((movement) => ({
            lineId: lineOfKey.get(movement.idempotencyKey) ?? data.returnId,
            itemId: movement.itemId,
            quantity: movement.quantity,
            unitCostBase: movement.unitCostBase,
            valueBase: movement.valueBase,
          })),
          totalValueBase: total.toString(),
        },
      }),
      { aggregateType: 'StockMovement', aggregateId: data.returnId },
    );
  }

  /** A `movements-applied` rebuilt from what the ledger already holds for a
   * return, so a replay answers the same lines it applied the first time. */
  private async answerFromLedger(
    tx: Prisma.TransactionClient,
    envelope: EventEnvelope,
    returnId: string,
  ): Promise<void> {
    const existing = await tx.$queryRawUnsafe<
      Array<{
        item_id: string;
        source_line_id: string | null;
        quantity: string;
        unit_cost_base: string;
        value_base: string;
      }>
    >(
      `SELECT item_id, source_line_id, quantity, unit_cost_base, value_base
         FROM stock_movements
        WHERE source_type = 'SALES_RETURN'
          AND source_id = $1::uuid
        ORDER BY id`,
      returnId,
    );
    if (existing.length === 0) {
      return; // Nothing was applied and nothing is recorded: nothing to say.
    }

    const total = existing.reduce(
      (sum, movement) => sum.plus(decimalOf(movement.value_base)),
      new Decimal(0),
    );
    await this.outbox.add(
      tx,
      makeEventEnvelope({
        type: INVENTORY_MOVEMENTS_APPLIED_EVENT,
        version: 1,
        producer: 'inventory',
        occurredAt: new Date().toISOString(),
        correlationId: envelope.correlationId,
        causationId: envelope.id,
        actor: {},
        data: {
          sourceType: 'SALES_RETURN',
          sourceId: returnId,
          lines: existing.map((movement) => ({
            lineId: movement.source_line_id ?? returnId,
            itemId: movement.item_id,
            quantity: decimalOf(movement.quantity).toString(),
            unitCostBase: decimalOf(movement.unit_cost_base).toString(),
            valueBase: decimalOf(movement.value_base).toString(),
          })),
          totalValueBase: total.toString(),
        },
      }),
      { aggregateType: 'StockMovement', aggregateId: returnId },
    );
  }

  private async applyConfirmed(
    tx: Prisma.TransactionClient,
    envelope: EventEnvelope,
  ): Promise<void> {
    const data = salesOrderConfirmedDataSchema.parse(envelope.data);
    const result = await this.reservations.reserve(tx, data.orderId, data.lines);

    if (result.shortages.length > 0) {
      await this.outbox.add(
        tx,
        makeEventEnvelope({
          type: INVENTORY_RESERVATION_REJECTED_EVENT,
          version: 1,
          producer: 'inventory',
          occurredAt: new Date().toISOString(),
          correlationId: envelope.correlationId,
          causationId: envelope.id,
          actor: {},
          data: {
            orderId: data.orderId,
            reasons: result.shortages,
          },
        }),
        { aggregateType: 'StockReservation', aggregateId: data.orderId },
      );
      return;
    }

    if (result.applied.length === 0) {
      // Every line was already held (a retry under a new event id): nothing
      // changed, so there is nothing to answer.
      return;
    }

    await this.outbox.add(
      tx,
      makeEventEnvelope({
        type: INVENTORY_RESERVATION_APPLIED_EVENT,
        version: 1,
        producer: 'inventory',
        occurredAt: new Date().toISOString(),
        correlationId: envelope.correlationId,
        causationId: envelope.id,
        actor: {},
        data: {
          orderId: data.orderId,
          lines: result.applied,
        },
      }),
      { aggregateType: 'StockReservation', aggregateId: data.orderId },
    );
  }

  /**
   * The invoice half (M4.7.1). A republished event — a new id, the same
   * invoice — answers `movements-applied` again from the ledger's costs, so
   * M4.7.2's monitor can unstick an invoice whose reply was lost, while the
   * goods are still only taken once.
   */
  private async applyInvoice(
    tx: Prisma.TransactionClient,
    envelope: EventEnvelope,
  ): Promise<void> {
    const data = salesInvoiceSubmittedDataSchema.parse(envelope.data);
    const result = await this.invoices.issue(tx, {
      invoiceId: data.invoiceId,
      orderId: data.orderId,
      businessDate: data.businessDate,
      lines: data.lines,
      createdBy: envelope.actor.userId ?? null,
    });

    if (!result.ok) {
      await this.outbox.add(
        tx,
        makeEventEnvelope({
          type: INVENTORY_MOVEMENTS_REJECTED_EVENT,
          version: 1,
          producer: 'inventory',
          occurredAt: new Date().toISOString(),
          correlationId: envelope.correlationId,
          causationId: envelope.id,
          actor: {},
          data: {
            sourceType: SALE_SOURCE_TYPE,
            sourceId: data.invoiceId,
            reasons: result.reasons,
          },
        }),
        { aggregateType: 'StockMovement', aggregateId: data.invoiceId },
      );
      return;
    }

    const total = result.lines.reduce(
      (sum, line) => sum.plus(decimalOf(line.valueBase)),
      new Decimal(0),
    );
    await this.outbox.add(
      tx,
      makeEventEnvelope({
        type: INVENTORY_MOVEMENTS_APPLIED_EVENT,
        version: 1,
        producer: 'inventory',
        occurredAt: new Date().toISOString(),
        correlationId: envelope.correlationId,
        causationId: envelope.id,
        actor: {},
        data: {
          sourceType: SALE_SOURCE_TYPE,
          sourceId: data.invoiceId,
          lines: result.lines,
          totalValueBase: total.toString(),
        },
      }),
      { aggregateType: 'StockMovement', aggregateId: data.invoiceId },
    );
  }

  /** The patterns this queue is bound to (the runner sets the topology). */
  static readonly patterns = [
    SALES_ORDER_CONFIRMED_EVENT,
    SALES_ORDER_CANCELLED_EVENT,
    SALES_INVOICE_SUBMITTED_EVENT,
    SALES_INVOICE_CANCELLED_EVENT,
    SALES_RETURN_CONFIRMED_EVENT,
  ] as const;
}
