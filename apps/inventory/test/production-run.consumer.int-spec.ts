import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConfirmChannel } from 'amqplib';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { newEventId, type EventEnvelope } from '@bkdash/contracts';
import { configureMoney } from '@bkdash/money';
import { OutboxService } from '@bkdash/outbox';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { StockEngine } from '../src/stock/stock-engine.js';
import { ProductionRunConsumer } from '../src/consumers/production-run.consumer.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

const RAW_A = '0190f0aa-0000-7000-8000-0000000000a1';
const RAW_B = '0190f0aa-0000-7000-8000-0000000000a2';
const RAW_STRICT = '0190f0aa-0000-7000-8000-0000000000a3';
const RAW_C = '0190f0aa-0000-7000-8000-0000000000a5';
const RAW_D = '0190f0aa-0000-7000-8000-0000000000a6';
const OUT_A = '0190f0aa-0000-7000-8000-0000000000b1';
const OUT_B = '0190f0aa-0000-7000-8000-0000000000b2';
const OUT_C = '0190f0aa-0000-7000-8000-0000000000b5';
const OUT_D = '0190f0aa-0000-7000-8000-0000000000b6';

/** Exposes the dedupe + effect path without a broker: no queue, no channel. */
class TestableConsumer extends ProductionRunConsumer {
  handle(envelope: EventEnvelope): Promise<void> {
    return this.handleEnvelope(envelope);
  }
}

/**
 * M3.4 verification of docs/tasks/m3.md, flow 3 of 13-flows.md:
 *
 * - a run with two outputs of different weights gives the correct unit costs
 *   (765 and 255 from 1,020 of material cost, i.e. 153 and 51 per unit);
 * - the distributed total equals the total material cost;
 * - `extraCostBase` joins that cost before the split;
 * - a rejection leaves every balance untouched (the savepoint undoes the
 *   consumptions that preceded the refused one);
 * - a repeated event repeats no movement.
 *
 * The test drives the real consumer, dedupe row and outbox; only RabbitMQ is
 * left out, because the dispatch layer already has its cross-service coverage
 * in `purchase-integration.int-spec.ts`.
 */
describe('production run consumption (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let postgres: StartedPostgres;
  let consumer: TestableConsumer;

  beforeAll(async () => {
    configureMoney({
      base: { code: 'SYP', decimals: 0 },
      secondary: { code: 'USD', decimals: 2 },
    });
    postgres = await startPostgres();
    const migrated = spawnSync(
      process.execPath,
      ['scripts/prisma-loop.mjs', 'migrate-deploy', 'inventory'],
      {
        cwd: repoRoot,
        env: { ...process.env, INVENTORY_DATABASE_URL: postgres.url },
        encoding: 'utf8',
      },
    );
    if (migrated.status !== 0) {
      throw new Error(
        `prisma-loop migrate-deploy failed:\n${migrated.stdout}\n${migrated.stderr}`,
      );
    }

    const moduleRef = await Test.createTestingModule({
      imports: [PrismaModule.forRoot({ url: postgres.url })],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);

    await prisma.unit.create({
      data: { code: 'KG', name: 'Kilogram', kind: 'WEIGHT' },
    });
    for (const [id, sku, type, allowNegative] of [
      [RAW_A, 'RAW-A', 'RAW_MATERIAL', true],
      [RAW_B, 'RAW-B', 'RAW_MATERIAL', true],
      [RAW_STRICT, 'RAW-STRICT', 'RAW_MATERIAL', false],
      [RAW_C, 'RAW-C', 'RAW_MATERIAL', true],
      [RAW_D, 'RAW-D', 'RAW_MATERIAL', true],
      [OUT_A, 'OUT-A', 'FINISHED_GOOD', true],
      [OUT_B, 'OUT-B', 'FINISHED_GOOD', true],
      [OUT_C, 'OUT-C', 'FINISHED_GOOD', true],
      [OUT_D, 'OUT-D', 'FINISHED_GOOD', true],
    ] as const) {
      await prisma.item.create({
        data: {
          id,
          sku,
          type,
          name: sku,
          unitCode: 'KG',
          allowNegative,
          minStockLevel: null,
        },
      });
    }

    // Opening stock, each batch on its own item because the tests run in order
    // and share the database: A/B at the two-product prices, C and D alone.
    const outbox = new OutboxService();
    await prisma.$transaction((tx) =>
      new StockEngine(outbox).apply(tx, [
        {
          itemId: RAW_A,
          type: 'PURCHASE',
          quantity: '10',
          unitCostBase: '100',
          sourceType: 'PURCHASE_INVOICE',
          sourceId: '0190f0aa-0000-7000-8000-0000000000f1',
          seq: 1,
          businessDate: '2026-05-01',
        },
        {
          itemId: RAW_B,
          type: 'PURCHASE',
          quantity: '4',
          unitCostBase: '5',
          sourceType: 'PURCHASE_INVOICE',
          sourceId: '0190f0aa-0000-7000-8000-0000000000f2',
          seq: 1,
          businessDate: '2026-05-01',
        },
        {
          itemId: RAW_STRICT,
          type: 'PURCHASE',
          quantity: '2',
          unitCostBase: '7',
          sourceType: 'PURCHASE_INVOICE',
          sourceId: '0190f0aa-0000-7000-8000-0000000000f3',
          seq: 1,
          businessDate: '2026-05-01',
        },
        {
          itemId: RAW_C,
          type: 'PURCHASE',
          quantity: '10',
          unitCostBase: '100',
          sourceType: 'PURCHASE_INVOICE',
          sourceId: '0190f0aa-0000-7000-8000-0000000000f4',
          seq: 1,
          businessDate: '2026-05-01',
        },
        {
          itemId: RAW_D,
          type: 'PURCHASE',
          quantity: '4',
          unitCostBase: '5',
          sourceType: 'PURCHASE_INVOICE',
          sourceId: '0190f0aa-0000-7000-8000-0000000000f5',
          seq: 1,
          businessDate: '2026-05-01',
        },
      ]),
    );

    consumer = new TestableConsumer({} as ConfirmChannel, {
      client: prisma,
      engine: new StockEngine(outbox),
      outbox,
    });
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  function completedRun(options: {
    runId: string;
    materials: Array<{ materialItemId: string; actualQty: string }>;
    outputs: Array<{
      itemId: string;
      goodQty: string;
      rejectQty: string;
      allocationWeight: string;
    }>;
    extraCostBase?: string;
  }): EventEnvelope {
    return {
      id: newEventId(),
      type: 'production.run.completed.v1',
      version: 1,
      producer: 'production',
      occurredAt: '2026-05-02T08:00:00.000Z',
      correlationId: newEventId(),
      actor: {},
      data: {
        runId: options.runId,
        businessDate: '2026-05-02',
        materials: options.materials,
        outputs: options.outputs,
        extraCostBase: options.extraCostBase ?? '0',
      },
    };
  }

  const balanceOf = (itemId: string) =>
    prisma.stockBalance.findUnique({ where: { itemId } });

  it('consumes materials and enters two outputs at their weighted cost', async () => {
    const runId = '0190f0aa-0000-7000-8000-0000000000c1';
    await consumer.handle(
      completedRun({
        runId,
        materials: [
          { materialItemId: RAW_A, actualQty: '10' },
          { materialItemId: RAW_B, actualQty: '4' },
        ],
        outputs: [
          { itemId: OUT_A, goodQty: '5', rejectQty: '1', allocationWeight: '3' },
          { itemId: OUT_B, goodQty: '5', rejectQty: '0', allocationWeight: '1' },
        ],
      }),
    );

    const movements = await prisma.stockMovement.findMany({
      where: { sourceId: runId },
      orderBy: { idempotencyKey: 'asc' },
    });
    expect(
      movements.map((movement) => [
        movement.type,
        movement.itemId,
        movement.quantity.toString(),
        movement.unitCostBase.toString(),
        movement.valueBase.toString(),
      ]),
    ).toEqual([
      ['PRODUCTION_CONSUME', RAW_A, '-10', '100', '-1000'],
      ['PRODUCTION_CONSUME', RAW_B, '-4', '5', '-20'],
      ['PRODUCTION_OUTPUT', OUT_A, '5', '153', '765'],
      ['PRODUCTION_OUTPUT', OUT_B, '5', '51', '255'],
    ]);

    // 1,020 of material cost went out at the average and came back in as stock
    // worth exactly 1,020: nothing was created or lost by the split. The cost
    // of A's rejected unit stays on A's good units because it sits in the
    // weight, not in a second rounding.
    expect((await balanceOf(RAW_A))!.onHand.toString()).toBe('0');
    expect((await balanceOf(RAW_B))!.onHand.toString()).toBe('0');
    expect((await balanceOf(OUT_A))!.onHand.toString()).toBe('5');
    expect((await balanceOf(OUT_A))!.avgCostBase.toString()).toBe('153');
    expect((await balanceOf(OUT_B))!.onHand.toString()).toBe('5');
    expect((await balanceOf(OUT_B))!.avgCostBase.toString()).toBe('51');

    const applied = await prisma.outboxEvent.findMany({
      where: { type: 'inventory.movements-applied.v1', aggregateId: runId },
    });
    expect(applied).toHaveLength(1);
    const payload = applied[0].payload as {
      sourceType: string;
      sourceId: string;
      businessDate: string;
      totalValueBase: string;
      lines: Array<{
        lineId: string;
        itemId: string;
        quantity: string;
        unitCostBase: string;
        valueBase: string;
        type: string;
      }>;
    };
    expect(payload.sourceType).toBe('PRODUCTION_RUN');
    expect(payload.sourceId).toBe(runId);
    // The document's day, so finance prices the period the run belongs to.
    expect(payload.businessDate).toBe('2026-05-02');
    expect(payload.totalValueBase).toBe('1020');
    expect(payload.lines).toHaveLength(4);
    // The type travels too (M5.9.1): finance projects the OUTPUT lines' cost.
    expect(payload.lines).toContainEqual({
      lineId: OUT_A,
      itemId: OUT_A,
      quantity: '5',
      unitCostBase: '153',
      valueBase: '765',
      type: 'PRODUCTION_OUTPUT',
    });
  });

  it('does not repeat the movements when the same event is delivered twice', async () => {
    const runId = '0190f0aa-0000-7000-8000-0000000000c2';
    const envelope = completedRun({
      runId,
      materials: [{ materialItemId: RAW_C, actualQty: '10' }],
      outputs: [{ itemId: OUT_C, goodQty: '10', rejectQty: '0', allocationWeight: '1' }],
    });

    await consumer.handle(envelope);
    await consumer.handle(envelope);

    const movements = await prisma.stockMovement.findMany({
      where: { sourceId: runId },
    });
    expect(movements).toHaveLength(2);
    // 10 at 100 in, 10 out at 100: cost preserved.
    expect((await balanceOf(OUT_C))!.avgCostBase.toString()).toBe('100');
    expect(
      await prisma.outboxEvent.count({
        where: { type: 'inventory.movements-applied.v1', aggregateId: runId },
      }),
    ).toBe(1);
    const processed = await prisma.$queryRawUnsafe<Array<{ count: bigint }>>(
      `SELECT COUNT(*)::bigint AS count FROM processed_messages
        WHERE consumer = 'inventory-production-run' AND message_id = $1::uuid`,
      envelope.id,
    );
    expect(processed[0].count).toBe(1n);
  });

  it('adds extraCostBase to the cost the outputs carry', async () => {
    const runId = '0190f0aa-0000-7000-8000-0000000000c3';
    await consumer.handle(
      completedRun({
        runId,
        materials: [{ materialItemId: RAW_D, actualQty: '4' }],
        outputs: [{ itemId: OUT_D, goodQty: '4', rejectQty: '0', allocationWeight: '1' }],
        extraCostBase: '30',
      }),
    );

    const movements = await prisma.stockMovement.findMany({
      where: { sourceId: runId, type: 'PRODUCTION_OUTPUT' },
    });
    // D cost 4 x 5 = 20, plus 30 of extra cost = 50 over 4 units.
    expect(movements).toHaveLength(1);
    expect(movements[0].unitCostBase.toString()).toBe('12.5');
    expect(movements[0].valueBase.toString()).toBe('50');
  });

  it('rejects the whole run and leaves every balance unchanged', async () => {
    const runId = '0190f0aa-0000-7000-8000-0000000000c4';
    const beforeA = await balanceOf(RAW_A);
    const beforeStrict = await balanceOf(RAW_STRICT);

    // A is consumed first and succeeds; the strict material then refuses to go
    // below zero. The savepoint must undo A's consumption too.
    await consumer.handle(
      completedRun({
        runId,
        materials: [
          { materialItemId: RAW_A, actualQty: '1' },
          { materialItemId: RAW_STRICT, actualQty: '5' },
        ],
        outputs: [{ itemId: OUT_A, goodQty: '1', rejectQty: '0', allocationWeight: '1' }],
      }),
    );

    expect(await prisma.stockMovement.count({ where: { sourceId: runId } })).toBe(0);
    expect((await balanceOf(RAW_A))!.onHand.toString()).toBe(
      beforeA!.onHand.toString(),
    );
    expect((await balanceOf(RAW_STRICT))!.onHand.toString()).toBe(
      beforeStrict!.onHand.toString(),
    );
    expect(
      await prisma.outboxEvent.count({
        where: { type: 'inventory.movements-applied.v1', aggregateId: runId },
      }),
    ).toBe(0);

    const rejected = await prisma.outboxEvent.findMany({
      where: { type: 'inventory.movements-rejected.v1', aggregateId: runId },
    });
    expect(rejected).toHaveLength(1);
    expect(rejected[0].payload).toMatchObject({
      sourceType: 'PRODUCTION_RUN',
      sourceId: runId,
      reasons: [{ itemId: RAW_STRICT, requested: '-5', available: '2' }],
    });
  });
});
