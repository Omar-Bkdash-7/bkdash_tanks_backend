import {
  INVENTORY_MOVEMENTS_APPLIED_EVENT,
  INVENTORY_MOVEMENTS_REJECTED_EVENT,
  PROCUREMENT_PURCHASE_INVOICE_CANCELLED_EVENT,
  PROCUREMENT_PURCHASE_INVOICE_CONFIRMED_EVENT,
  makeEventEnvelope,
  procurementPurchaseInvoiceCancelledDataSchema,
  procurementPurchaseInvoiceConfirmedDataSchema,
  type EventEnvelope,
} from '@bkdash/contracts';
import { decimalOf } from '@bkdash/money';
import { IdempotentConsumer } from '@bkdash/outbox';
import type { OutboxService, RawSqlClient } from '@bkdash/outbox';
import { Decimal } from 'decimal.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { StockEngine, type StockMovementRequest } from '../stock/stock-engine.js';
import { InsufficientStockError } from '../stock/stock-errors.js';

/** The queue pair of the purchase side (12-events `<consumer>.<producer>`). */
export const INVENTORY_PROCUREMENT_QUEUE = 'inventory.procurement';
export const INVENTORY_PROCUREMENT_DLQ = 'inventory.procurement.dlq';

/**
 * The purchase-invoice consumer of docs/tasks/m2.md M2.8 and flow 2 of
 * 13-flows.md:
 *
 * - `procurement.purchase-invoice.confirmed.v1` → `PURCHASE` movements through
 *   the stock engine (the weighted average updates itself), then
 *   `inventory.movements-applied.v1`;
 * - `procurement.purchase-invoice.cancelled.v1` → reversing movements through
 *   `reversalOfId`, then `inventory.movements-applied.v1`;
 * - a refusal by the negative-stock policy (`InsufficientStockError`) is a
 *   BUSINESS answer: `inventory.movements-rejected.v1` carries its reasons and
 *   the message is acked — retrying the same event would fail identically.
 *
 * Delivery is at-least-once and processing is exactly once: the base class
 * inserts `processed_messages(consumer, message_id)` first, inside the SAME
 * transaction as the movements and the reply event. A redelivery finds the row
 * and skips everything; a failed effect rolls the dedupe row back and the
 * retry applies cleanly. The engine's own `idempotencyKey`
 * (`PURCHASE_INVOICE:{invoiceId}:{lineId}:1`, `:REV` for a reversal) is the
 * second line of defence when a retry arrives as a NEW event id.
 */
export class PurchaseInvoiceConsumer extends IdempotentConsumer {
  private readonly engine: StockEngine;
  private readonly outbox: OutboxService;

  constructor(
    channel: import('amqplib').ConfirmChannel,
    options: {
      client: PrismaService;
      engine: StockEngine;
      outbox: OutboxService;
      prefetch?: number;
    },
  ) {
    super(channel, INVENTORY_PROCUREMENT_QUEUE, INVENTORY_PROCUREMENT_DLQ, {
      consumerName: 'inventory-purchase-invoice',
      client: options.client,
      prefetch: options.prefetch,
    });
    this.engine = options.engine;
    this.outbox = options.outbox;
  }

  protected async apply(
    tx: RawSqlClient,
    envelope: EventEnvelope,
  ): Promise<void> {
    // The idempotent consumer's tx is the service client's transaction; the
    // engine narrows it to the typed TransactionClient (same connection).
    const client = tx as unknown as Prisma.TransactionClient;

    if (envelope.type === PROCUREMENT_PURCHASE_INVOICE_CONFIRMED_EVENT) {
      await this.applyConfirmed(client, envelope);
      return;
    }
    if (envelope.type === PROCUREMENT_PURCHASE_INVOICE_CANCELLED_EVENT) {
      await this.applyCancelled(client, envelope);
      return;
    }
  }

  private async applyConfirmed(
    tx: Prisma.TransactionClient,
    envelope: EventEnvelope,
  ): Promise<void> {
    const data = procurementPurchaseInvoiceConfirmedDataSchema.parse(
      envelope.data,
    );
    const lineIdOf = new Map(
      data.lines.map((line) => [line.itemId, line.lineId]),
    );
    const requests: StockMovementRequest[] = data.lines.map((line) => ({
      itemId: line.itemId,
      type: 'PURCHASE',
      quantity: line.quantity,
      unitCostBase: line.unitCostBase,
      sourceType: 'PURCHASE_INVOICE',
      sourceId: data.invoiceId,
      sourceLineId: line.lineId,
      seq: 1,
      businessDate: data.businessDate,
    }));

    let result;
    try {
      result = await this.engine.apply(tx, requests);
    } catch (error) {
      if (error instanceof InsufficientStockError) {
        await this.publishRejected(tx, data.invoiceId, error, envelope);
        return;
      }
      throw error;
    }

    if (result.applied.length === 0) {
      // Every movement already existed under the same idempotency key (a retry
      // carried by a new event id): nothing changed, so nothing to report.
      return;
    }

    await this.publishApplied(
      tx,
      data.invoiceId,
      result.applied.map((movement) => ({
        lineId: lineIdOf.get(movement.itemId) ?? movement.itemId,
        itemId: movement.itemId,
        quantity: movement.quantity,
        unitCostBase: movement.unitCostBase,
        valueBase: movement.valueBase,
      })),
      envelope,
    );
  }

  private async applyCancelled(
    tx: Prisma.TransactionClient,
    envelope: EventEnvelope,
  ): Promise<void> {
    const data = procurementPurchaseInvoiceCancelledDataSchema.parse(
      envelope.data,
    );
    const originals = await tx.$queryRawUnsafe<
      Array<{ id: string; item_id: string; source_line_id: string | null }>
    >(
      `SELECT id, item_id, source_line_id
         FROM stock_movements
        WHERE source_type = 'PURCHASE_INVOICE'
          AND source_id = $1::uuid
          AND reversal_of_id IS NULL
        ORDER BY id`,
      data.invoiceId,
    );
    if (originals.length === 0) {
      return; // Nothing was applied (a rejected invoice): nothing to reverse.
    }

    const businessDate = new Date().toISOString().slice(0, 10);
    const requests: StockMovementRequest[] = originals.map((original) => ({
      itemId: original.item_id,
      type: 'PURCHASE',
      sourceType: 'PURCHASE_INVOICE',
      sourceId: data.invoiceId,
      sourceLineId: original.source_line_id,
      seq: 1,
      businessDate,
      reversalOfId: original.id,
    }));

    let result;
    try {
      result = await this.engine.apply(tx, requests);
    } catch (error) {
      if (error instanceof InsufficientStockError) {
        await this.publishRejected(tx, data.invoiceId, error, envelope);
        return;
      }
      throw error;
    }

    if (result.applied.length === 0) {
      return;
    }

    await this.publishApplied(
      tx,
      data.invoiceId,
      result.applied.map((movement) => ({
        lineId: movement.reversalOfId ?? movement.id,
        itemId: movement.itemId,
        quantity: movement.quantity,
        unitCostBase: movement.unitCostBase,
        valueBase: movement.valueBase,
      })),
      envelope,
    );
  }

  private async publishApplied(
    tx: Prisma.TransactionClient,
    invoiceId: string,
    lines: Array<{
      lineId: string;
      itemId: string;
      quantity: string;
      unitCostBase: string;
      valueBase: string;
    }>,
    envelope: EventEnvelope,
  ): Promise<void> {
    const total = lines.reduce(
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
          sourceType: 'PURCHASE_INVOICE',
          sourceId: invoiceId,
          lines,
          totalValueBase: total.toString(),
        },
      }),
      { aggregateType: 'StockMovement', aggregateId: invoiceId },
    );
  }

  private async publishRejected(
    tx: Prisma.TransactionClient,
    invoiceId: string,
    error: InsufficientStockError,
    envelope: EventEnvelope,
  ): Promise<void> {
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
          sourceType: 'PURCHASE_INVOICE',
          sourceId: invoiceId,
          reasons: error.reasons,
        },
      }),
      { aggregateType: 'StockMovement', aggregateId: invoiceId },
    );
  }

  /** The patterns this queue is bound to (the runner sets the topology). */
  static readonly patterns = [
    PROCUREMENT_PURCHASE_INVOICE_CONFIRMED_EVENT,
    PROCUREMENT_PURCHASE_INVOICE_CANCELLED_EVENT,
  ] as const;
}
