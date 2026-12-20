import {
  INVENTORY_MOVEMENTS_APPLIED_EVENT,
  INVENTORY_MOVEMENTS_REJECTED_EVENT,
  PRODUCTION_FUEL_USAGE_RECORDED_EVENT,
  PRODUCTION_FUEL_USAGE_VOIDED_EVENT,
  PRODUCTION_RUN_COMPLETED_EVENT,
  PRODUCTION_RUN_REVERSED_EVENT,
  makeEventEnvelope,
  productionFuelUsageRecordedDataSchema,
  productionFuelUsageVoidedDataSchema,
  productionRunCompletedDataSchema,
  productionRunReversedDataSchema,
  type EventEnvelope,
} from '@bkdash/contracts';
import {
  IdempotentConsumer,
  type OutboxService,
  type RawSqlClient,
} from '@bkdash/outbox';
import { Decimal } from 'decimal.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import {
  StockEngine,
  type AppliedMovement,
  type StockMovementRequest,
} from '../stock/stock-engine.js';
import { InsufficientStockError } from '../stock/stock-errors.js';
import { distributeCost } from './production-costing.js';

/** The queue pair of the production side (12-events `<consumer>.<producer>`). */
export const INVENTORY_PRODUCTION_QUEUE = 'inventory.production';
export const INVENTORY_PRODUCTION_DLQ = 'inventory.production.dlq';

const SAVEPOINT = 'production_run_movements';

/**
 * The production-run consumer of docs/tasks/m3.md M3.4 and flow 3 of
 * 13-flows.md.
 *
 * `production.run.completed.v1` carries the numbers production already fixed —
 * each material's `actualQty`, each output's `goodQty`, `rejectQty` and
 * `allocationWeight` — and this handler turns them into stock:
 *
 * 1. every material is consumed at the CURRENT average (`PRODUCTION_CONSUME`,
 *    negative quantity);
 * 2. the cost of those movements plus `extraCostBase` is split by
 *    `allocationWeight` and divided by each output's good quantity;
 * 3. every output enters stock at that cost (`PRODUCTION_OUTPUT`);
 * 4. `inventory.movements-applied.v1` reports the movements and their costs.
 *
 * All of it is one transaction (the idempotent consumer's), and the two engine
 * calls sit inside an SQL SAVEPOINT: the output cost can only be computed
 * AFTER the consumptions have moved the averages, but a refusal of either
 * half must leave NOTHING behind. Without the savepoint a refused output
 * would commit the consumptions that came before it — "no partial effect"
 * would be a comment instead of a property. On a refusal the savepoint is
 * rolled back and only `inventory.movements-rejected.v1` is written.
 *
 * A redelivery of the same message id stops at `processed_messages`; a NEW
 * event id for the same run stops at the engine's idempotency keys, which is
 * why `seq` numbers the run's whole movement list (materials, then outputs)
 * rather than giving every line `seq: 1`.
 *
 * `production.run.reversed.v1` (M3.5, rule 4) reverses every movement the run
 * raised: the engine reads the originals and writes the negation at the
 * originals' cost, with `reversalOfId` pointing back. A refused reversal (the
 * produced stock was consumed) answers `rejected` and leaves the ledger as it
 * was; the run's status is already REVERSED on production's side, so the two
 * sides can be brought back together by re-sending.
 *
 * The same queue carries production's FUEL documents (M3.6): a recorded log
 * is one `FUEL_CONSUMPTION` at the current average, and a voided log is the
 * reversal of that movement. One queue per (consumer, producer) pair is the
 * topology rule, so the routing lives here rather than in a second consumer
 * competing for the same messages.
 */
export class ProductionRunConsumer extends IdempotentConsumer {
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
    super(channel, INVENTORY_PRODUCTION_QUEUE, INVENTORY_PRODUCTION_DLQ, {
      consumerName: 'inventory-production-run',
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
    const client = tx as unknown as Prisma.TransactionClient;

    if (envelope.type === PRODUCTION_RUN_REVERSED_EVENT) {
      await this.applyReversal(tx, client, envelope);
      return;
    }
    if (envelope.type === PRODUCTION_FUEL_USAGE_RECORDED_EVENT) {
      await this.applyFuel(tx, client, envelope);
      return;
    }
    if (envelope.type === PRODUCTION_FUEL_USAGE_VOIDED_EVENT) {
      await this.applyFuelVoid(tx, client, envelope);
      return;
    }

    const data = productionRunCompletedDataSchema.parse(envelope.data);
    const applied = await this.applyMovements(tx, client, data, envelope);
    if (applied === null || applied.length === 0) {
      // Refused (the rejection is already written), or every key already
      // existed: either way there is nothing to report.
      return;
    }

    // The value ADDED to stock: what the outputs are worth (the consumption
    // lines carry the negative side of the same cost).
    const total = applied
      .filter((movement) => movement.type === 'PRODUCTION_OUTPUT')
      .reduce((sum, movement) => sum.plus(movement.valueBase), new Decimal(0));
    await this.publishApplied(
      client,
      'PRODUCTION_RUN',
      data.runId,
      applied,
      total,
      data.businessDate,
      envelope,
    );
  }

  /** Rule 4: every original movement of the run, reversed one by one. */
  private async applyReversal(
    raw: RawSqlClient,
    tx: Prisma.TransactionClient,
    envelope: EventEnvelope,
  ): Promise<void> {
    const data = productionRunReversedDataSchema.parse(envelope.data);
    const originals = await tx.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT id
         FROM stock_movements
        WHERE source_type = 'PRODUCTION_RUN'
          AND source_id = $1::uuid
          AND reversal_of_id IS NULL
        ORDER BY id`,
      data.runId,
    );
    if (originals.length === 0) {
      return; // A run inventory never applied has nothing to take back.
    }

    await raw.$executeRawUnsafe(`SAVEPOINT ${SAVEPOINT}`);
    let result;
    try {
      result = await this.engine.apply(
        tx,
        originals.map((original, index) => ({
          // The original dictates item, type, sign and cost. The line id is
          // the original's id, so each reversal of a run has its own key.
          itemId: original.id,
          type: 'PRODUCTION_CONSUME' as const,
          sourceType: 'PRODUCTION_RUN' as const,
          sourceId: data.runId,
          sourceLineId: original.id,
          seq: index + 1,
          businessDate: new Date().toISOString().slice(0, 10),
          reversalOfId: original.id,
        })),
      );
      await raw.$executeRawUnsafe(`RELEASE SAVEPOINT ${SAVEPOINT}`);
    } catch (error) {
      await raw.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
      if (error instanceof InsufficientStockError) {
        await this.publishRejected(tx, data.runId, error, envelope);
        return;
      }
      throw error;
    }

    if (result.applied.length === 0) {
      return;
    }
    const net = result.applied.reduce(
      (sum, movement) => sum.plus(movement.valueBase),
      new Decimal(0),
    );
    await this.publishApplied(
      tx,
      'PRODUCTION_RUN',
      data.runId,
      result.applied,
      net,
      today(),
      envelope,
    );
  }

  /**
   * Runs both halves inside one savepoint and returns the movements actually
   * written, or `null` when the run was refused with no effect.
   */
  private async applyMovements(
    raw: RawSqlClient,
    tx: Prisma.TransactionClient,
    data: ReturnType<typeof productionRunCompletedDataSchema.parse>,
    envelope: EventEnvelope,
  ): Promise<AppliedMovement[] | null> {
    const consumptions: StockMovementRequest[] = data.materials.map(
      (material, index) => ({
        itemId: material.materialItemId,
        type: 'PRODUCTION_CONSUME',
        quantity: new Decimal(material.actualQty).negated().toString(),
        sourceType: 'PRODUCTION_RUN',
        sourceId: data.runId,
        sourceLineId: material.materialItemId,
        seq: index + 1,
        businessDate: data.businessDate,
      }),
    );

    await raw.$executeRawUnsafe(`SAVEPOINT ${SAVEPOINT}`);
    try {
      const consumed = await this.engine.apply(tx, consumptions);
      const materialCost = consumed.applied
        .reduce((sum, movement) => sum.plus(movement.valueBase), new Decimal(0))
        .abs();
      const costed = distributeCost(
        materialCost.plus(data.extraCostBase).toString(),
        data.outputs,
      );

      const outputs: StockMovementRequest[] = costed.map((output, index) => ({
        itemId: output.itemId,
        type: 'PRODUCTION_OUTPUT',
        quantity: output.goodQty,
        unitCostBase: output.unitCostBase,
        sourceType: 'PRODUCTION_RUN',
        sourceId: data.runId,
        sourceLineId: output.itemId,
        seq: data.materials.length + index + 1,
        businessDate: data.businessDate,
      }));

      const produced =
        outputs.length === 0 ? { applied: [] as AppliedMovement[] } : await this.engine.apply(tx, outputs);

      await raw.$executeRawUnsafe(`RELEASE SAVEPOINT ${SAVEPOINT}`);
      return [...consumed.applied, ...produced.applied];
    } catch (error) {
      // Undo both halves: a refused output must not leave the consumption
      // behind, and a refused material must not leave the earlier materials.
      await raw.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
      if (error instanceof InsufficientStockError) {
        await this.publishRejected(tx, data.runId, error, envelope);
        return null;
      }
      throw error;
    }
  }

  /** M3.6: one FUEL_CONSUMPTION at the current average, then the reply. */
  private async applyFuel(
    raw: RawSqlClient,
    tx: Prisma.TransactionClient,
    envelope: EventEnvelope,
  ): Promise<void> {
    const data = productionFuelUsageRecordedDataSchema.parse(envelope.data);
    await raw.$executeRawUnsafe(`SAVEPOINT ${SAVEPOINT}`);
    let result;
    try {
      result = await this.engine.apply(tx, [
        {
          itemId: data.fuelItemId,
          type: 'FUEL_CONSUMPTION',
          quantity: new Decimal(data.quantity).negated().toString(),
          sourceType: 'FUEL_USAGE',
          sourceId: data.usageId,
          sourceLineId: data.fuelItemId,
          seq: 1,
          businessDate: data.businessDate,
        },
      ]);
      await raw.$executeRawUnsafe(`RELEASE SAVEPOINT ${SAVEPOINT}`);
    } catch (error) {
      await raw.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
      if (error instanceof InsufficientStockError) {
        await this.publishRejectedFor(
          tx,
          'FUEL_USAGE',
          data.usageId,
          error,
          envelope,
        );
        return;
      }
      throw error;
    }
    if (result.applied.length === 0) {
      return;
    }
    const value = result.applied
      .reduce((sum, movement) => sum.plus(movement.valueBase), new Decimal(0))
      .abs();
    await this.publishApplied(
      tx,
      'FUEL_USAGE',
      data.usageId,
      result.applied,
      value,
      data.businessDate,
      envelope,
    );
  }

  /** M3.6: a voided log reverses the consumption it caused, if any. */
  private async applyFuelVoid(
    raw: RawSqlClient,
    tx: Prisma.TransactionClient,
    envelope: EventEnvelope,
  ): Promise<void> {
    const data = productionFuelUsageVoidedDataSchema.parse(envelope.data);
    const originals = await tx.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT id
         FROM stock_movements
        WHERE source_type = 'FUEL_USAGE'
          AND source_id = $1::uuid
          AND reversal_of_id IS NULL
        ORDER BY id`,
      data.usageId,
    );
    if (originals.length === 0) {
      return; // A log inventory never applied has nothing to take back.
    }

    await raw.$executeRawUnsafe(`SAVEPOINT ${SAVEPOINT}`);
    let result;
    try {
      result = await this.engine.apply(
        tx,
        originals.map((original, index) => ({
          itemId: original.id,
          type: 'FUEL_CONSUMPTION' as const,
          sourceType: 'FUEL_USAGE' as const,
          sourceId: data.usageId,
          sourceLineId: original.id,
          seq: index + 1,
          businessDate: new Date().toISOString().slice(0, 10),
          reversalOfId: original.id,
        })),
      );
      await raw.$executeRawUnsafe(`RELEASE SAVEPOINT ${SAVEPOINT}`);
    } catch (error) {
      await raw.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
      if (error instanceof InsufficientStockError) {
        await this.publishRejectedFor(
          tx,
          'FUEL_USAGE',
          data.usageId,
          error,
          envelope,
        );
        return;
      }
      throw error;
    }
    if (result.applied.length === 0) {
      return;
    }
    const value = result.applied.reduce(
      (sum, movement) => sum.plus(movement.valueBase),
      new Decimal(0),
    );
    await this.publishApplied(
      tx,
      'FUEL_USAGE',
      data.usageId,
      result.applied,
      value,
      today(),
      envelope,
    );
  }

  private async publishApplied(
    tx: Prisma.TransactionClient,
    sourceType: 'PRODUCTION_RUN' | 'FUEL_USAGE',
    sourceId: string,
    applied: readonly AppliedMovement[],
    totalValueBase: Decimal,
    businessDate: string,
    envelope: EventEnvelope,
  ): Promise<void> {
    const lines = applied.map((movement) => ({
      // The two halves both use the item as their line id, which is exactly
      // what inventory's movement rows carry as `sourceLineId`.
      lineId: movement.itemId,
      itemId: movement.itemId,
      quantity: movement.quantity,
      unitCostBase: movement.unitCostBase,
      valueBase: movement.valueBase,
      // M5.9.1: finance projects the run's cost from its OUTPUT lines, and
      // the sign alone cannot tell them from the consumed materials.
      type: movement.type,
    }));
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
          sourceType,
          sourceId,
          businessDate,
          lines,
          totalValueBase: totalValueBase.toString(),
        },
      }),
      { aggregateType: 'StockMovement', aggregateId: sourceId },
    );
  }

  private async publishRejected(
    tx: Prisma.TransactionClient,
    runId: string,
    error: InsufficientStockError,
    envelope: EventEnvelope,
  ): Promise<void> {
    await this.publishRejectedFor(
      tx,
      'PRODUCTION_RUN',
      runId,
      error,
      envelope,
    );
  }

  private async publishRejectedFor(
    tx: Prisma.TransactionClient,
    sourceType: 'PRODUCTION_RUN' | 'FUEL_USAGE',
    sourceId: string,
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
          sourceType,
          sourceId,
          reasons: error.reasons,
        },
      }),
      { aggregateType: 'StockMovement', aggregateId: sourceId },
    );
  }

  /** The patterns this queue is bound to (the runner sets the topology). */
  static readonly patterns = [
    PRODUCTION_RUN_COMPLETED_EVENT,
    PRODUCTION_RUN_REVERSED_EVENT,
    PRODUCTION_FUEL_USAGE_RECORDED_EVENT,
    PRODUCTION_FUEL_USAGE_VOIDED_EVENT,
  ] as const;
}

/**
 * The business date of a reversal: it undoes a document whose own date is gone
 * from the event, so the day it was undone is the honest answer.
 */
function today(): string {
  return new Date().toISOString().slice(0, 10);
}
