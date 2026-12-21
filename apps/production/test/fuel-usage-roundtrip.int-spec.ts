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
import { FuelService } from '../src/fuel/fuel.service.js';
import type { ResolvedItem } from '../src/boms/bom.service.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');
const ACTOR = { userId: '0190f0aa-0000-7000-8000-0000000000ee' };
const DIESEL = '0190f0aa-0000-7000-8000-0000000000d1';

/**
 * M3.6 verification (docs/tasks/m3.md): logging fuel for a generator lowers
 * the fuel balance at the average cost and stores that cost; voiding restores
 * the balance through a reversing movement.
 */
describe('fuel usage and inventory (cross-service)', () => {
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
  let fuel: FuelService;
  let equipmentId: string;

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
      data: { code: 'L', name: 'Litre', kind: 'VOLUME' },
    });
    await inventoryPrisma.item.create({
      data: {
        id: DIESEL,
        sku: 'DIESEL',
        type: 'CONSUMABLE',
        name: 'Diesel',
        unitCode: 'L',
        allowNegative: false,
        minStockLevel: null,
      },
    });
    // 100 L at 12.5: the average the consumption will be priced at.
    await inventoryPrisma.$transaction((tx) =>
      new StockEngine().apply(tx, [
        {
          itemId: DIESEL,
          type: 'PURCHASE',
          quantity: '100',
          unitCostBase: '12.5',
          sourceType: 'PURCHASE_INVOICE',
          sourceId: '0190f0aa-0000-7000-8000-0000000000f1',
          seq: 1,
          businessDate: '2026-07-01',
        },
      ]),
    );

    const equipment = await productionPrisma.equipment.create({
      data: {
        code: 'GEN-1',
        name: 'Generator 1',
        type: 'GENERATOR',
        status: 'ACTIVE',
        defaultFuelItemId: DIESEL,
      },
    });
    equipmentId = equipment.id;

    const resolver = {
      async resolve(itemId: string) {
        if (itemId !== DIESEL) {
          return { ok: false as const, reason: 'not_found' as const };
        }
        const item: ResolvedItem = {
          itemId: DIESEL,
          sku: 'DIESEL',
          name: 'Diesel',
          unitCode: 'L',
        };
        return { ok: true as const, item };
      },
    };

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
    fuel = new FuelService({ prisma: productionPrisma, outbox, items: resolver });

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
    // `stop()` cancels the consumer but does not wait for a message already in
    // its handler; closing the channel under it makes the retry path publish
    // to a closed channel (an unhandled rejection at teardown).
    await new Promise((resolve) => setTimeout(resolve, 500));
    await channel?.close().catch(() => undefined);
    await confirmChannel?.close().catch(() => undefined);
    await connection?.close().catch(() => undefined);
    await inventoryApp?.close();
    await productionApp?.close();
    await rabbit?.stop();
    await productionDb?.stop();
    await inventoryDb?.stop();
  }, 120_000);

  const logState = (usageId: string) =>
    productionPrisma.fuelUsageLog.findUniqueOrThrow({ where: { id: usageId } });
  const balanceOf = () =>
    inventoryPrisma.stockBalance.findUnique({ where: { itemId: DIESEL } });

  let usageId: string;

  it('refuses a fuel item inventory does not know', async () => {
    const refused = await fuel.create({
      actor: ACTOR,
      equipmentId,
      fuelItemId: '0190f0aa-0000-7000-8000-0000000000ff',
      quantity: '1',
      businessDate: '2026-07-02',
    });
    expect(refused).toMatchObject({
      ok: false,
      reason: 'fuel_item_not_found',
    });
  });

  it('consumes the fuel at the average and stores the cost', async () => {
    const created = await fuel.create({
      actor: ACTOR,
      equipmentId,
      fuelItemId: DIESEL,
      quantity: '10',
      businessDate: '2026-07-02',
      hoursRun: '4.5',
    });
    if (!created.ok) throw new Error(`create failed: ${created.reason}`);
    usageId = created.log.usageId;
    expect(created.log.status).toBe('CONFIRMED');
    expect(created.log.inventoryStatus).toBe('PENDING');
    expect(created.log.fuelSku).toBe('DIESEL');
    expect(created.log.equipmentCode).toBe('GEN-1');

    const applied = await waitFor(
      () => logState(usageId),
      (row) => row.inventoryStatus === 'APPLIED',
      'inventory to consume the fuel',
    );
    expect(applied.unitCostBase?.toString()).toBe('12.5');
    expect(applied.totalCostBase?.toString()).toBe('125');

    const balance = await balanceOf();
    expect(balance!.onHand.toString()).toBe('90');
    expect(balance!.avgCostBase.toString()).toBe('12.5');

    const movement = await inventoryPrisma.stockMovement.findFirstOrThrow({
      where: { sourceId: usageId },
    });
    expect(movement.type).toBe('FUEL_CONSUMPTION');
    expect(movement.quantity.toString()).toBe('-10');
    expect(movement.unitCostBase.toString()).toBe('12.5');
    expect(movement.valueBase.toString()).toBe('-125');
  });

  it('voids the log and restores the balance through a reversal', async () => {
    const voided = await fuel.void({
      actor: ACTOR,
      usageId,
      reason: 'meter misread',
    });
    if (!voided.ok) throw new Error(`void failed: ${voided.reason}`);
    expect(voided.log.status).toBe('VOIDED');
    expect(voided.log.voidReason).toBe('meter misread');

    await waitFor(
      () =>
        inventoryPrisma.stockMovement.count({
          where: { sourceId: usageId, reversalOfId: { not: null } },
        }),
      (count) => count === 1,
      'inventory to reverse the fuel consumption',
    );

    const balance = await balanceOf();
    expect(balance!.onHand.toString()).toBe('100');
    expect(balance!.avgCostBase.toString()).toBe('12.5');

    const original = await inventoryPrisma.stockMovement.findFirstOrThrow({
      where: { sourceId: usageId, reversalOfId: null },
    });
    const reversal = await inventoryPrisma.stockMovement.findFirstOrThrow({
      where: { sourceId: usageId, reversalOfId: { not: null } },
    });
    expect(reversal.reversalOfId).toBe(original.id);
    expect(reversal.quantity.toString()).toBe('10');
    expect(reversal.valueBase.toString()).toBe('125');

    // The document keeps the cost of the consumption it recorded.
    const final = await logState(usageId);
    expect(final.totalCostBase?.toString()).toBe('125');
    expect(final.inventoryStatus).toBe('APPLIED');
  });

  it('refuses to void a log twice', async () => {
    expect(await fuel.void({ actor: ACTOR, usageId })).toEqual({
      ok: false,
      reason: 'not_voidable',
    });
  });
});
