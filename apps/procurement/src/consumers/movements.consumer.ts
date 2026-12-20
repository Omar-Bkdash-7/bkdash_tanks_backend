import {
  INVENTORY_MOVEMENTS_APPLIED_EVENT,
  INVENTORY_MOVEMENTS_REJECTED_EVENT,
  inventoryMovementsAppliedDataSchema,
  inventoryMovementsRejectedDataSchema,
  type EventEnvelope,
} from '@bkdash/contracts';
import { IdempotentConsumer } from '@bkdash/outbox';
import type { RawSqlClient } from '@bkdash/outbox';
import type { PrismaService } from '../prisma/prisma.service.js';

/** The queue pair of the purchase-invoice sync state (M2.8). */
export const PROCUREMENT_INVENTORY_QUEUE = 'procurement.inventory';
export const PROCUREMENT_INVENTORY_DLQ = 'procurement.inventory.dlq';

/**
 * Keeps `purchase_invoices.inventoryStatus` honest (docs/design/06-procurement.md
 * rule 3, flow 2 of 13-flows.md):
 *
 * - `inventory.movements-applied.v1` for a purchase invoice → `APPLIED`, the
 *   error cleared;
 * - `inventory.movements-rejected.v1` → `FAILED` with the reasons on
 *   `inventoryError`, for the retry screen (the retry RPC republishes the
 *   confirmation; inventory's movement idempotency makes it safe).
 *
 * APPLIED only ever touches a CONFIRMED invoice: a late reply must not
 * resurrect a document the user cancelled. FAILED is recorded whatever the
 * status — a cancelled invoice whose reversal inventory refused is exactly the
 * inconsistency the retry screen exists for (the retry then republishes the
 * cancellation, not the confirmation).
 *
 * The dedupe transaction is the effect's transaction (processed_messages first).
 */
export class InventoryMovementsConsumer extends IdempotentConsumer {
  constructor(
    channel: import('amqplib').ConfirmChannel,
    options: { client: PrismaService; prefetch?: number },
  ) {
    super(channel, PROCUREMENT_INVENTORY_QUEUE, PROCUREMENT_INVENTORY_DLQ, {
      consumerName: 'procurement-inventory-sync',
      client: options.client,
      prefetch: options.prefetch,
    });
  }

  protected async apply(
    tx: RawSqlClient,
    envelope: EventEnvelope,
  ): Promise<void> {
    if (envelope.type === INVENTORY_MOVEMENTS_APPLIED_EVENT) {
      const data = inventoryMovementsAppliedDataSchema.parse(envelope.data);
      if (data.sourceType !== 'PURCHASE_INVOICE') {
        return; // Another document type's movements are not ours.
      }
      await tx.$executeRawUnsafe(
        `UPDATE purchase_invoices
            SET inventory_status = 'APPLIED', inventory_error = NULL,
                updated_at = now()
          WHERE id = $1::uuid AND status = 'CONFIRMED'`,
        data.sourceId,
      );
      return;
    }

    if (envelope.type === INVENTORY_MOVEMENTS_REJECTED_EVENT) {
      const data = inventoryMovementsRejectedDataSchema.parse(envelope.data);
      if (data.sourceType !== 'PURCHASE_INVOICE') {
        return;
      }
      const message = data.reasons
        .map(
          (reason) =>
            `${reason.itemId} requested ${reason.requested}, available ${reason.available}`,
        )
        .join('; ');
      await tx.$executeRawUnsafe(
        `UPDATE purchase_invoices
            SET inventory_status = 'FAILED', inventory_error = $2,
                updated_at = now()
          WHERE id = $1::uuid`,
        data.sourceId,
        message,
      );
    }
  }

  static readonly patterns = [
    INVENTORY_MOVEMENTS_APPLIED_EVENT,
    INVENTORY_MOVEMENTS_REJECTED_EVENT,
  ] as const;
}
