import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { configureMoney } from '@bkdash/money';
import { EventPublisher, setupTopology } from '@bkdash/messaging';
import { OutboxService, OutboxWorker } from '@bkdash/outbox';
import {
  startPostgres,
  startRabbitMq,
  type StartedPostgres,
  type StartedRabbitMq,
} from '@bkdash/testing';
import * as amqp from 'amqplib';
import type { Channel, ChannelModel, ConfirmChannel } from 'amqplib';

import { PrismaModule as InventoryPrismaModule } from '../../inventory/src/prisma/prisma.module.js';
import { PrismaService as InventoryPrisma } from '../../inventory/src/prisma/prisma.service.js';
import { ProductionRunConsumer } from '../../inventory/src/consumers/production-run.consumer.js';
import { StockEngine } from '../../inventory/src/stock/stock-engine.js';
import { PrismaModule as ProductionPrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService as ProductionPrisma } from '../src/prisma/prisma.service.js';
import { InventoryRepliesConsumer } from '../src/consumers/inventory-replies.consumer.js';
import { RunService } from '../src/runs/run.service.js';
import type { ResolvedItem } from '../src/boms/bom.service.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');
const ACTOR = { userId: '0190f0aa-0000-7000-8000-0000000000ee' };
const MATERIAL = '0190f0aa-0000-7000-8000-0000000000a1';
const PRODUCT = '0190f0aa-0000-7000-8000-0000000000b1';

/**
 * M3.5 verification (docs/tasks/m3.md) over two databases and RabbitMQ:
 *
 * 1. a run is rejected for lack of a material → COMPLETED + FAILED with the
 *    reason, and no stock moved;
 * 2. the material is purchased, the run is re-sent → APPLIED, and the costs
 *    the ledger used come back onto the run, its materials and its outputs;
 * 3. reversing the completed run → REVERSED, inventory's movements reversed
 *    with `reversalOfId`, and every balance back where it started.
 */
describe('production run and inventory round trip (cross-service)', () => {
  let inventoryDb: StartedPostgres;
  let productionDb: StartedPostgres;
  let rabbit: StartedRabbitMq;
  let inventoryPrisma: InventoryPrisma;
  let productionPrisma: ProductionPrisma;
  let connection: ChannelModel;
  let channel: Channel;
  let confirmChannel: ConfirmChannel;
  let workers: OutboxWorker[] = [];
  let consumerTags: string[] = [];
  let inventoryApp: INestApplication;
  let productionApp: INestApplication;
  let runConsumer: ProductionRunConsumer;
  let repliesConsumer: InventoryRepliesConsumer;
  let runs: RunService;
  let bomId: string;
  let runId: string;

  function migrate(app: 'inventory' | 'production', url: string): void {
    const result = spawnSync(
      process.execPath,
      ['scripts/prisma-loop.mjs', 'migrate-deploy', app],
      {
        cwd: repoRoot,
        env: { ...process.env, [`${app.toUpperCase()}_DATABASE_URL`]: url },
        encoding: 'utf8',
      },
    );
    if (result.status !== 0) {
      throw new Error(
        `prisma-loop ${app} failed:\n${result.stdout}\n${result.stderr}`,
      );
    }
  }

  async function waitFor<T>(
    read: () => Promise<T>,
    done: (value: T) => boolean,
    label: string,
  ): Promise<T> {
    const deadline = Date.now() + 20_000;
    for (;;) {
      const value = await read();
      if (done(value)) return value;
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for ${label}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  beforeAll(async () => {
    configureMoney({
      base: { code: 'SYP', decimals: 0 },
      secondary: { code: 'USD', decimals: 2 },
    });
    inventoryDb = await startPostgres();
    productionDb = await startPostgres();
    rabbit = await startRabbitMq();
    migrate('inventory', inventoryDb.url);
    migrate('production', productionDb.url);

    const inventoryModule = await Test.createTestingModule({
      imports: [InventoryPrismaModule.forRoot({ url: inventoryDb.url })],
    }).compile();
    inventoryApp = inventoryModule.createNestApplication();
    await inventoryApp.init();
    inventoryPrisma = inventoryModule.get(InventoryPrisma);

    const productionModule = await Test.createTestingModule({
      imports: [ProductionPrismaModule.forRoot({ url: productionDb.url })],
    }).compile();
    productionApp = productionModule.createNestApplication();
    await productionApp.init();
    productionPrisma = productionModule.get(ProductionPrisma);

    await inventoryPrisma.unit.create({
      data: { code: 'KG', name: 'Kilogram', kind: 'WEIGHT' },
    });
    for (const [id, sku, type, allowNegative] of [
      [MATERIAL, 'RAW-M', 'RAW_MATERIAL', false],
      [PRODUCT, 'PROD-P', 'FINISHED_GOOD', true],
    ] as const) {
      await inventoryPrisma.item.create({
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

    const resolver = {
      async resolve(itemId: string) {
        if (itemId !== PRODUCT) {
          return { ok: false as const, reason: 'not_found' as const };
        }
        const item: ResolvedItem = {
          itemId: PRODUCT,
          sku: 'PROD-P',
          name: 'PROD-P',
          unitCode: 'KG',
        };
        return { ok: true as const, item };
      },
    };

    const bom = await productionPrisma.bom.create({
      data: {
        itemId: PRODUCT,
        itemSku: 'PROD-P',
        itemName: 'PROD-P',
        version: 1,
        status: 'ACTIVE',
        lines: {
          create: [
            {
              materialItemId: MATERIAL,
              materialSku: 'RAW-M',
              materialName: 'RAW-M',
              unitCode: 'KG',
              quantityPerUnit: '1',
            },
          ],
        },
      },
    });
    bomId = bom.id;

    connection = await amqp.connect(rabbit.url);
    channel = await connection.createChannel();
    confirmChannel = await connection.createConfirmChannel();

    await setupTopology(confirmChannel, {
      bindings: [
        {
          consumer: 'inventory',
          producer: 'production',
          patterns: [...ProductionRunConsumer.patterns],
        },
        {
          consumer: 'production',
          producer: 'inventory',
          patterns: [...InventoryRepliesConsumer.patterns],
        },
      ],
      retryDelaysMs: [100, 200, 300],
    });

    const publisher = new EventPublisher({ channel: confirmChannel });
    for (const client of [inventoryPrisma, productionPrisma]) {
      const worker = new OutboxWorker({
        client,
        publisher,
        pollIntervalMs: 50,
        backoffDelaysMs: [100, 200, 300],
      });
      worker.start();
      workers.push(worker);
    }

    const outbox = new OutboxService();
    runConsumer = new ProductionRunConsumer(confirmChannel, {
      client: inventoryPrisma,
      engine: new StockEngine(outbox),
      outbox,
    });
    repliesConsumer = new InventoryRepliesConsumer(confirmChannel, {
      client: productionPrisma,
    });
    runs = new RunService({ prisma: productionPrisma, outbox, items: resolver });

    consumerTags = [await runConsumer.start(), await repliesConsumer.start()];
  }, 180_000);

  afterAll(async () => {
    for (const worker of workers) {
      await worker.stop().catch(() => undefined);
    }
    for (const [index, consumer] of [runConsumer, repliesConsumer].entries()) {
      const tag = consumerTags[index];
      if (tag) await consumer.stop(tag).catch(() => undefined);
    }
    await channel?.close().catch(() => undefined);
    await confirmChannel?.close().catch(() => undefined);
    await connection?.close().catch(() => undefined);
    await inventoryApp?.close();
    await productionApp?.close();
    await rabbit?.stop();
    await productionDb?.stop();
    await inventoryDb?.stop();
  }, 120_000);

  const runState = (runId: string) =>
    productionPrisma.productionRun.findUniqueOrThrow({ where: { id: runId } });
  const balanceOf = (itemId: string) =>
    inventoryPrisma.stockBalance.findUnique({ where: { itemId } });

  it('leaves a rejected run COMPLETED and FAILED without moving stock', async () => {
    const created = await runs.create({
      actor: ACTOR,
      businessDate: '2026-06-01',
      outputs: [{ bomId, goodQty: '5' }],
    });
    if (!created.ok) throw new Error(`create failed: ${created.reason}`);
    runId = created.run.runId;

    const completed = await runs.complete({ actor: ACTOR, runId });
    if (!completed.ok) throw new Error(`complete failed: ${completed.reason}`);
    expect(completed.run.inventoryStatus).toBe('PENDING');

    const failed = await waitFor(
      () => runState(runId),
      (row) => row.inventoryStatus === 'FAILED',
      'inventory to reject the run',
    );
    expect(failed.status).toBe('COMPLETED');
    expect(failed.inventoryError).toContain(MATERIAL);
    expect(failed.inventoryError).toContain('requested -5');
    expect(await inventoryPrisma.stockMovement.count({ where: { sourceId: runId } })).toBe(0);
    expect((await balanceOf(MATERIAL))).toBeNull();
  });

  it('re-sends after the material is purchased and stores the ledger costs', async () => {
    // The cause is fixed: 10 KG arrive at 100 each.
    await inventoryPrisma.$transaction((tx) =>
      new StockEngine().apply(tx, [
        {
          itemId: MATERIAL,
          type: 'PURCHASE',
          quantity: '10',
          unitCostBase: '100',
          sourceType: 'PURCHASE_INVOICE',
          sourceId: '0190f0aa-0000-7000-8000-0000000000f1',
          seq: 1,
          businessDate: '2026-06-02',
        },
      ]),
    );

    const resent = await runs.resend({ actor: ACTOR, runId });
    if (!resent.ok) throw new Error(`resend failed: ${resent.reason}`);
    expect(resent.run.inventoryStatus).toBe('PENDING');
    expect(resent.run.inventoryError).toBeNull();

    const applied = await waitFor(
      () => runState(runId),
      (row) => row.inventoryStatus === 'APPLIED',
      'inventory to apply the re-sent run',
    );
    // 5 KG at 100 = 500 of material cost, carried entirely by the output.
    expect(applied.materialCostBase?.toString()).toBe('500');
    expect(applied.totalCostBase?.toString()).toBe('500');

    const materials = await productionPrisma.productionRunMaterial.findMany({
      where: { runId },
    });
    expect(materials).toHaveLength(1);
    expect(materials[0].unitCostBase?.toString()).toBe('100');
    expect(materials[0].totalCostBase?.toString()).toBe('500');

    const outputs = await productionPrisma.productionRunOutput.findMany({
      where: { runId },
    });
    expect(outputs).toHaveLength(1);
    expect(outputs[0].unitCostBase?.toString()).toBe('100');
    expect(outputs[0].totalCostBase?.toString()).toBe('500');

    // Stock: 5 left of the material, 5 products at 100.
    expect((await balanceOf(MATERIAL))!.onHand.toString()).toBe('5');
    expect((await balanceOf(PRODUCT))!.onHand.toString()).toBe('5');
    expect((await balanceOf(PRODUCT))!.avgCostBase.toString()).toBe('100');
  });

  it('reverses the run and every balance returns through reversalOfId rows', async () => {
    const reversed = await runs.reverse({
      actor: ACTOR,
      runId,
      reason: 'wrong recipe',
    });
    if (!reversed.ok) throw new Error(`reverse failed: ${reversed.reason}`);
    expect(reversed.run.status).toBe('REVERSED');

    await waitFor(
      () =>
        inventoryPrisma.stockMovement.count({
          where: { sourceId: runId, reversalOfId: { not: null } },
        }),
      (count) => count === 2,
      'inventory to reverse both movements',
    );

    expect((await balanceOf(MATERIAL))!.onHand.toString()).toBe('10');
    expect((await balanceOf(PRODUCT))!.onHand.toString()).toBe('0');

    const originals = await inventoryPrisma.stockMovement.findMany({
      where: { sourceId: runId, reversalOfId: null },
    });
    const reversals = await inventoryPrisma.stockMovement.findMany({
      where: { sourceId: runId, reversalOfId: { not: null } },
    });
    expect(originals).toHaveLength(2);
    expect(reversals).toHaveLength(2);
    expect(new Set(reversals.map((row) => row.reversalOfId))).toEqual(
      new Set(originals.map((row) => row.id)),
    );
    // The reversals carry the originals' costs with the opposite sign.
    const consume = originals.find((row) => row.type === 'PRODUCTION_CONSUME')!;
    const consumeReversal = reversals.find(
      (row) => row.reversalOfId === consume.id,
    )!;
    expect(consumeReversal.quantity.toString()).toBe('5');
    expect(consumeReversal.unitCostBase.toString()).toBe('100');
    expect(consumeReversal.valueBase.toString()).toBe('500');

    // The document keeps its history: COMPLETED then REVERSED, and the costs
    // of the completion are untouched by the negative movements.
    const history = await productionPrisma.statusHistory.findMany({
      where: { entityType: 'ProductionRun', entityId: runId },
      orderBy: { createdAt: 'asc' },
    });
    expect(history.map((row) => row.toStatus)).toEqual([
      'PLANNED',
      'COMPLETED',
      'REVERSED',
    ]);
    const final = await runState(runId);
    expect(final.materialCostBase?.toString()).toBe('500');
    expect(final.totalCostBase?.toString()).toBe('500');
  });
});
