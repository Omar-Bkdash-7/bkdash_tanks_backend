import {
  INVENTORY_MOVEMENTS_APPLIED_EVENT,
  INVENTORY_MOVEMENTS_REJECTED_EVENT,
  inventoryMovementsAppliedDataSchema,
  inventoryMovementsRejectedDataSchema,
  type EventEnvelope,
} from '@bkdash/contracts';
import { IdempotentConsumer, type RawSqlClient } from '@bkdash/outbox';
import { Decimal } from 'decimal.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/** The queue pair of production's inventory sync (12-events). */
export const PRODUCTION_INVENTORY_QUEUE = 'production.inventory';
export const PRODUCTION_INVENTORY_DLQ = 'production.inventory.dlq';

/**
 * Keeps `production_runs.inventoryStatus` and its costs honest (M3.5, rules 3
 * and 4 of 07-production.md):
 *
 * - `inventory.movements-applied.v1` for a run → `APPLIED`, and the costs the
 *   ledger actually used come back onto the document: each material's
 *   `unitCostBase`/`totalCostBase`, each output's, and the run's
 *   `materialCostBase`/`totalCostBase`. Production never computes these
 *   itself: inventory's averages are the truth, and a run must show the cost
 *   it really caused.
 * - `inventory.movements-rejected.v1` → `FAILED` with the reasons in
 *   `inventoryError` (rule 3). The run stays COMPLETED; the re-send RPC
 *   republishes the same event once the cause is fixed.
 *
 * A reply for a REVERSED run only refreshes the status: its costs belong to
 * the completion that happened and must not be overwritten by the negative
 * values of the reversing movements.
 */
export class InventoryRepliesConsumer extends IdempotentConsumer {
  constructor(
    channel: import('amqplib').ConfirmChannel,
    options: { client: PrismaService; prefetch?: number },
  ) {
    super(channel, PRODUCTION_INVENTORY_QUEUE, PRODUCTION_INVENTORY_DLQ, {
      consumerName: 'production-inventory-sync',
      client: options.client,
      prefetch: options.prefetch,
    });
  }

  protected async apply(
    tx: RawSqlClient,
    envelope: EventEnvelope,
  ): Promise<void> {
    const client = tx as unknown as Prisma.TransactionClient;

    if (envelope.type === INVENTORY_MOVEMENTS_APPLIED_EVENT) {
      await this.applyApplied(client, envelope);
      return;
    }
    if (envelope.type === INVENTORY_MOVEMENTS_REJECTED_EVENT) {
      await this.applyRejected(client, envelope);
    }
  }

  private async applyApplied(
    tx: Prisma.TransactionClient,
    envelope: EventEnvelope,
  ): Promise<void> {
    const data = inventoryMovementsAppliedDataSchema.parse(envelope.data);
    if (data.sourceType === 'FUEL_USAGE') {
      await this.applyAppliedFuel(tx, data);
      return;
    }
    if (data.sourceType !== 'PRODUCTION_RUN') {
      return; // Another document type's movements are not ours.
    }
    const run = await tx.productionRun.findUnique({
      where: { id: data.sourceId },
      select: { id: true, status: true },
    });
    if (run === null) {
      return;
    }

    if (run.status !== 'COMPLETED') {
      // A reversed run: the stock moved back, the costs stay as completed.
      await tx.productionRun.update({
        where: { id: run.id },
        data: { inventoryStatus: 'APPLIED', inventoryError: null },
      });
      return;
    }

    const materials = new Map<
      string,
      { unitCostBase?: string; totalCostBase: Decimal }
    >();
    const outputs = new Map<
      string,
      { unitCostBase?: string; totalCostBase: Decimal }
    >();
    for (const line of data.lines) {
      // Consumptions carry negative quantities, outputs positive ones; the
      // sign tells the two halves apart even when an item is on both sides.
      const negative = line.quantity.startsWith('-');
      const target = negative ? materials : outputs;
      const value = new Decimal(line.valueBase).abs();
      const existing = target.get(line.itemId);
      target.set(line.itemId, {
        unitCostBase: line.unitCostBase,
        totalCostBase: (existing?.totalCostBase ?? new Decimal(0)).plus(value),
      });
    }

    let materialCost = new Decimal(0);
    for (const [materialItemId, cost] of materials) {
      await tx.productionRunMaterial.updateMany({
        where: { runId: run.id, materialItemId },
        data: {
          unitCostBase: cost.unitCostBase ?? null,
          totalCostBase: cost.totalCostBase.toDecimalPlaces(4).toString(),
        },
      });
      materialCost = materialCost.plus(cost.totalCostBase);
    }
    let totalCost = new Decimal(0);
    for (const [itemId, cost] of outputs) {
      await tx.productionRunOutput.updateMany({
        where: { runId: run.id, itemId },
        data: {
          unitCostBase: cost.unitCostBase ?? null,
          totalCostBase: cost.totalCostBase.toDecimalPlaces(4).toString(),
        },
      });
      totalCost = totalCost.plus(cost.totalCostBase);
    }

    await tx.productionRun.update({
      where: { id: run.id },
      data: {
        inventoryStatus: 'APPLIED',
        inventoryError: null,
        materialCostBase: materialCost.toDecimalPlaces(4).toString(),
        totalCostBase: totalCost.toDecimalPlaces(4).toString(),
      },
    });
  }

  /**
   * M3.6: a fuel log is one consumption line. Its cost is stored while the log
   * is CONFIRMED; the reply for a VOIDED log only refreshes the status, exactly
   * like a reversed run.
   */
  private async applyAppliedFuel(
    tx: Prisma.TransactionClient,
    data: {
      sourceId: string;
      lines: Array<{ unitCostBase: string; valueBase: string }>;
    },
  ): Promise<void> {
    const log = await tx.fuelUsageLog.findUnique({
      where: { id: data.sourceId },
      select: { id: true, status: true },
    });
    if (log === null) {
      return;
    }
    const line = data.lines[0];
    if (log.status !== 'CONFIRMED' || line === undefined) {
      await tx.fuelUsageLog.update({
        where: { id: log.id },
        data: { inventoryStatus: 'APPLIED' },
      });
      return;
    }
    await tx.fuelUsageLog.update({
      where: { id: log.id },
      data: {
        inventoryStatus: 'APPLIED',
        unitCostBase: line.unitCostBase,
        totalCostBase: new Decimal(line.valueBase).abs().toDecimalPlaces(4).toString(),
      },
    });
  }

  private async applyRejected(
    tx: Prisma.TransactionClient,
    envelope: EventEnvelope,
  ): Promise<void> {
    const data = inventoryMovementsRejectedDataSchema.parse(envelope.data);
    if (data.sourceType !== 'PRODUCTION_RUN' && data.sourceType !== 'FUEL_USAGE') {
      return;
    }
    const message = data.reasons
      .map(
        (reason) =>
          `${reason.itemId} requested ${reason.requested}, available ${reason.available}`,
      )
      .join('; ');
    if (data.sourceType === 'FUEL_USAGE') {
      await tx.fuelUsageLog.updateMany({
        where: { id: data.sourceId, status: 'CONFIRMED' },
        data: { inventoryStatus: 'FAILED', inventoryError: message },
      });
      return;
    }
    await tx.productionRun.updateMany({
      where: { id: data.sourceId, status: 'COMPLETED' },
      data: { inventoryStatus: 'FAILED', inventoryError: message },
    });
  }

  static readonly patterns = [
    INVENTORY_MOVEMENTS_APPLIED_EVENT,
    INVENTORY_MOVEMENTS_REJECTED_EVENT,
  ] as const;
}
