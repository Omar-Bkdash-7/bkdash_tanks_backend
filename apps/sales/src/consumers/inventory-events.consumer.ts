import {
  INVENTORY_ITEM_CHANGED_EVENT,
  INVENTORY_MOVEMENTS_APPLIED_EVENT,
  INVENTORY_MOVEMENTS_REJECTED_EVENT,
  INVENTORY_RESERVATION_APPLIED_EVENT,
  INVENTORY_RESERVATION_REJECTED_EVENT,
  inventoryItemChangedDataSchema,
  inventoryMovementsAppliedDataSchema,
  inventoryMovementsRejectedDataSchema,
  inventoryReservationAppliedDataSchema,
  inventoryReservationRejectedDataSchema,
  type EventEnvelope,
} from '@bkdash/contracts';
import { IdempotentConsumer } from '@bkdash/outbox';
import type { OutboxService, RawSqlClient } from '@bkdash/outbox';
import type { ConfirmChannel } from 'amqplib';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { InvoiceSagaService } from '../invoices/invoice-saga.service.js';

/** The queue pair sales reads inventory's events from (M4.2, M4.5). */
export const SALES_INVENTORY_QUEUE = 'sales.inventory';
export const SALES_INVENTORY_DLQ = 'sales.inventory.dlq';

/**
 * Everything sales learns from inventory, on the single
 * `sales.inventory` queue (12-events.md: one queue per consumer/producer pair,
 * so the two kinds of event share one consumer and one dedupe table):
 *
 * - `inventory.item.changed` keeps the SKU and the name on every price row
 *   current (M4.2). The rows are found by `item_id`, so one rename updates the
 *   item in **every** price list that prices it. The price itself is never
 *   touched: this is a display snapshot, and a rename is not a price decision.
 * - `inventory.reservation-applied` / `-rejected` (M4.5) move the order's
 *   `reservationStatus` from PENDING to APPLIED or FAILED. Only a CONFIRMED
 *   order is updated: an answer that arrives after the order was cancelled
 *   must not rewrite a document that no longer holds stock.
 * - `inventory.movements-applied` / `-rejected` for a `SALES_INVOICE` (M4.7.2)
 *   are the invoice saga's answer: the `InvoiceSagaService` stores the costs,
 *   confirms (with the ledger entry and `sales.invoice.confirmed`) or rejects
 *   with inventory's reasons. Only a `CONFIRMING` invoice is touched, so a
 *   duplicate reply changes nothing.
 *
 * `processed_messages` deduplicates a redelivery, and every UPDATE is
 * idempotent on its own, so a repeated event changes nothing.
 */
export class InventoryEventsConsumer extends IdempotentConsumer {
  private readonly saga: InvoiceSagaService;

  constructor(
    channel: ConfirmChannel,
    options: {
      client: PrismaService;
      outbox?: OutboxService;
      saga?: InvoiceSagaService;
      prefetch?: number;
    },
  ) {
    super(channel, SALES_INVENTORY_QUEUE, SALES_INVENTORY_DLQ, {
      consumerName: 'sales-inventory-events',
      client: options.client,
      prefetch: options.prefetch,
    });
    this.saga =
      options.saga ??
      new InvoiceSagaService({
        prisma: options.client,
        ...(options.outbox === undefined ? {} : { outbox: options.outbox }),
      });
  }

  protected async apply(
    tx: RawSqlClient,
    envelope: EventEnvelope,
  ): Promise<void> {
    if (envelope.type === INVENTORY_ITEM_CHANGED_EVENT) {
      const data = inventoryItemChangedDataSchema.parse(envelope.data);
      await tx.$executeRawUnsafe(
        `UPDATE price_list_items
            SET item_sku = $2, item_name = $3, updated_at = now()
          WHERE item_id = $1::uuid`,
        data.itemId,
        data.sku,
        data.name,
      );
      return;
    }

    if (envelope.type === INVENTORY_RESERVATION_APPLIED_EVENT) {
      const data = inventoryReservationAppliedDataSchema.parse(envelope.data);
      await this.setReservationStatus(tx, data.orderId, 'APPLIED');
      return;
    }

    if (envelope.type === INVENTORY_RESERVATION_REJECTED_EVENT) {
      const data = inventoryReservationRejectedDataSchema.parse(envelope.data);
      await this.setReservationStatus(tx, data.orderId, 'FAILED');
      return;
    }

    if (envelope.type === INVENTORY_MOVEMENTS_APPLIED_EVENT) {
      const data = inventoryMovementsAppliedDataSchema.parse(envelope.data);
      if (data.sourceType === 'SALES_RETURN') {
        await this.setReturnInventoryStatus(tx, data.sourceId, 'APPLIED');
        return;
      }
      if (data.sourceType !== 'SALES_INVOICE') {
        return; // A purchase invoice's or a run's costs are not ours.
      }
      await this.saga.applyApplied(
        tx as unknown as Prisma.TransactionClient,
        data,
        { correlationId: envelope.correlationId, causationId: envelope.id },
      );
      return;
    }

    if (envelope.type === INVENTORY_MOVEMENTS_REJECTED_EVENT) {
      const data = inventoryMovementsRejectedDataSchema.parse(envelope.data);
      if (data.sourceType === 'SALES_RETURN') {
        await this.setReturnInventoryStatus(tx, data.sourceId, 'FAILED');
        return;
      }
      if (data.sourceType !== 'SALES_INVOICE') {
        return;
      }
      await this.saga.applyRejected(
        tx as unknown as Prisma.TransactionClient,
        data,
      );
    }
  }

  /**
   * `stock was held` / `stock was refused` on a confirmed order. A rejected
   * hold leaves the order CONFIRMED on purpose: 08-sales.md gives the staff a
   * retry screen driven by this status, and the order itself was priced and
   * accepted — only its stock is missing.
   */
  private async setReservationStatus(
    tx: RawSqlClient,
    orderId: string,
    status: 'APPLIED' | 'FAILED',
  ): Promise<void> {
    await tx.$executeRawUnsafe(
      `UPDATE sales_orders
          SET reservation_status = $2::"SyncStatus", updated_at = now()
        WHERE id = $1::uuid
          AND status = 'CONFIRMED'`,
      orderId,
      status,
    );
  }

  /**
   * A return's `SALE_RETURN` answer (M4.9). The return itself is already
   * `CONFIRMED` — the credit exists whether or not inventory could move the
   * goods — so this only records how far inventory got: `APPLIED` or the retry
   * screen's `FAILED`.
   */
  private async setReturnInventoryStatus(
    tx: RawSqlClient,
    returnId: string,
    status: 'APPLIED' | 'FAILED',
  ): Promise<void> {
    await tx.$executeRawUnsafe(
      `UPDATE sales_returns
          SET inventory_status = $2::"SyncStatus", updated_at = now()
        WHERE id = $1::uuid
          AND status = 'CONFIRMED'`,
      returnId,
      status,
    );
  }

  static readonly patterns = [
    INVENTORY_ITEM_CHANGED_EVENT,
    INVENTORY_RESERVATION_APPLIED_EVENT,
    INVENTORY_RESERVATION_REJECTED_EVENT,
    INVENTORY_MOVEMENTS_APPLIED_EVENT,
    INVENTORY_MOVEMENTS_REJECTED_EVENT,
  ] as const;
}
