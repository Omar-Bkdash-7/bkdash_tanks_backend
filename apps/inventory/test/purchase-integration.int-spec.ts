import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EVENTS_EXCHANGE,
  INVENTORY_MOVEMENTS_APPLIED_EVENT,
  PROCUREMENT_PURCHASE_INVOICE_CONFIRMED_EVENT,
  type EventEnvelope,
} from '@bkdash/contracts';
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
import { PurchaseInvoiceConsumer } from '../../inventory/src/consumers/purchase-invoice.consumer.js';
import { StockEngine } from '../../inventory/src/stock/stock-engine.js';
import { PrismaModule as ProcurementPrismaModule } from '../../procurement/src/prisma/prisma.module.js';
import { PrismaService as ProcurementPrisma } from '../../procurement/src/prisma/prisma.service.js';
import { InventoryMovementsConsumer } from '../../procurement/src/consumers/movements.consumer.js';
import { PurchaseInvoicesService } from '../../procurement/src/purchasing/purchase-invoices.service.js';

const ITEM_ID = '0190f0aa-0000-7000-8000-00000000000a';
const ITEM_STRICT_ID = '0190f0aa-0000-7000-8000-00000000000c';
const ACTOR = { userId: '0190f0aa-0000-7000-8000-0000000000ee' };
const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

/**
 * M2.8 verification (docs/tasks/m2.md): the whole purchase → stock round trip
 * over TWO databases and RabbitMQ with Testcontainers.
 *
 * Wiring is the production one: each service's outbox worker publishes to the
 * shared exchange, `inventory.procurement` carries procurement's events and
 * `procurement.inventory` carries inventory's replies. The two consumers are
 * the real classes with their real idempotent transactions.
 */
describe('purchase invoice to stock (cross-service integration)', () => {
  let inventoryDb: StartedPostgres;
  let procurementDb: StartedPostgres;
  let rabbit: StartedRabbitMq;
  let inventoryPrisma: InventoryPrisma;
  let procurementPrisma: ProcurementPrisma;
  let channel: Channel;
  let confirmChannel: ConfirmChannel;
  let connection: ChannelModel;
  let workers: OutboxWorker[] = [];
  let inventoryApp: INestApplication;
  let procurementApp: INestApplication;
  let consumerTags: string[] = [];
  let purchaseConsumer: PurchaseInvoiceConsumer;
  let movementsConsumer: InventoryMovementsConsumer;
  let invoices: PurchaseInvoicesService;
  let supplierId: string;

  function migrate(app: 'inventory' | 'procurement', url: string): void {
    const result = spawnSync(
      process.execPath,
      ['scripts/prisma-loop.mjs', 'migrate-deploy', app],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          [`${app.toUpperCase()}_DATABASE_URL`]: url,
        },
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
    const deadline = Date.now() + 15_000;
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
    procurementDb = await startPostgres();
    rabbit = await startRabbitMq();
    migrate('inventory', inventoryDb.url);
    migrate('procurement', procurementDb.url);

    const inventoryModule = await Test.createTestingModule({
      imports: [InventoryPrismaModule.forRoot({ url: inventoryDb.url })],
    }).compile();
    inventoryApp = inventoryModule.createNestApplication();
    await inventoryApp.init();
    inventoryPrisma = inventoryModule.get(InventoryPrisma);

    const procurementModule = await Test.createTestingModule({
      imports: [ProcurementPrismaModule.forRoot({ url: procurementDb.url })],
    }).compile();
    procurementApp = procurementModule.createNestApplication();
    await procurementApp.init();
    procurementPrisma = procurementModule.get(ProcurementPrisma);

    await inventoryPrisma.unit.create({
      data: { code: 'KG', name: 'Kilogram', kind: 'WEIGHT' },
    });
    await inventoryPrisma.item.create({
      data: {
        id: ITEM_ID,
        sku: 'INT-ITEM',
        type: 'RAW_MATERIAL',
        name: 'Integration item',
        unitCode: 'KG',
        allowNegative: true,
        minStockLevel: null,
      },
    });
    await inventoryPrisma.item.create({
      data: {
        id: ITEM_STRICT_ID,
        sku: 'INT-STRICT',
        type: 'TRADED_GOOD',
        name: 'Strict item',
        unitCode: 'KG',
        allowNegative: false,
        minStockLevel: null,
      },
    });
    const supplier = await procurementPrisma.supplier.create({
      data: { code: 'SUP-INT', name: 'Integration supplier' },
    });
    supplierId = supplier.id;

    connection = await amqp.connect(rabbit.url);
    channel = await connection.createChannel();
    confirmChannel = await connection.createConfirmChannel();

    await setupTopology(confirmChannel, {
      bindings: [
        {
          consumer: 'inventory',
          producer: 'procurement',
          patterns: [...PurchaseInvoiceConsumer.patterns],
        },
        {
          consumer: 'procurement',
          producer: 'inventory',
          patterns: [...InventoryMovementsConsumer.patterns],
        },
      ],
      retryDelaysMs: [100, 200, 300],
    });

    const publisher = new EventPublisher({ channel: confirmChannel });
    for (const client of [inventoryPrisma, procurementPrisma]) {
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
    purchaseConsumer = new PurchaseInvoiceConsumer(confirmChannel, {
      client: inventoryPrisma,
      engine: new StockEngine(outbox),
      outbox,
    });
    movementsConsumer = new InventoryMovementsConsumer(confirmChannel, {
      client: procurementPrisma,
    });

    invoices = new PurchaseInvoicesService({
      prisma: procurementPrisma,
      outbox,
      items: {
        async resolve(itemId: string) {
          if (itemId === ITEM_ID) {
            return {
              itemId: ITEM_ID,
              sku: 'INT-ITEM',
              name: 'Integration item',
              unitCode: 'KG',
            };
          }
          if (itemId === ITEM_STRICT_ID) {
            return {
              itemId: ITEM_STRICT_ID,
              sku: 'INT-STRICT',
              name: 'Strict item',
              unitCode: 'KG',
            };
          }
          return null;
        },
      },
    });

    consumerTags = [await purchaseConsumer.start(), await movementsConsumer.start()];
  }, 180_000);

  afterAll(async () => {
    for (const worker of workers) {
      await worker.stop().catch(() => undefined);
    }
    for (const [index, consumer] of [
      purchaseConsumer,
      movementsConsumer,
    ].entries()) {
      const tag = consumerTags[index];
      if (tag) await consumer.stop(tag).catch(() => undefined);
    }
    await channel?.close().catch(() => undefined);
    await confirmChannel?.close().catch(() => undefined);
    await connection?.close().catch(() => undefined);
    await inventoryApp?.close();
    await procurementApp?.close();
    await rabbit?.stop();
    await procurementDb?.stop();
    await inventoryDb?.stop();
  }, 120_000);

  let seq = 0;
  async function confirmedInvoice(quantity: string, unitPrice: string) {
    seq += 1;
    const created = await invoices.create({
      actor: ACTOR,
      supplierId,
      supplierInvoiceNo: `INT-${seq}`,
      invoiceDate: '2026-04-01',
      currency: 'USD',
      fxRate: '1500',
      lines: [{ itemId: ITEM_ID, quantity, unitPrice }],
    });
    if (!created.ok) {
      throw new Error(`create failed: ${created.reason}`);
    }
    const confirmed = await invoices.confirm({
      actor: ACTOR,
      invoiceId: created.invoice.invoiceId,
    });
    if (!confirmed.ok) {
      throw new Error(`confirm failed: ${confirmed.reason}`);
    }
    return confirmed.invoice;
  }

  function invoiceState(invoiceId: string) {
    return procurementPrisma.purchaseInvoice.findUniqueOrThrow({
      where: { id: invoiceId },
    });
  }

  function balanceState() {
    return inventoryPrisma.stockBalance.findUnique({ where: { itemId: ITEM_ID } });
  }

  it('raises the balance and the weighted average from a confirmed invoice', async () => {
    const invoice = await confirmedInvoice('10', '100');

    await waitFor(
      () => invoiceState(invoice.invoiceId),
      (row) => row.inventoryStatus === 'APPLIED',
      'inventory to apply the first invoice',
    );

    const balance = await waitFor(
      balanceState,
      (row) => row !== null && row.onHand.toString() === '10',
      'the PURCHASE movement',
    );
    // 10 x 100 USD = 1,000 USD x 1,500 = 1,500,000 SYP -> 150,000 per kg.
    expect(balance!.avgCostBase.toString()).toBe('150000');
    expect(balance!.valueBase.toString()).toBe('1500000');

    const movement = await inventoryPrisma.stockMovement.findMany({
      where: { sourceId: invoice.invoiceId },
    });
    expect(movement).toHaveLength(1);
    expect(movement[0].type).toBe('PURCHASE');
    expect(movement[0].unitCostBase.toString()).toBe('150000');

    const applied = await inventoryPrisma.outboxEvent.findMany({
      where: {
        type: INVENTORY_MOVEMENTS_APPLIED_EVENT,
        aggregateId: invoice.invoiceId,
      },
    });
    expect(applied).toHaveLength(1);
    expect(applied[0].payload).toMatchObject({
      sourceType: 'PURCHASE_INVOICE',
      sourceId: invoice.invoiceId,
      totalValueBase: '1500000',
      lines: [
        {
          lineId: invoice.lines[0].lineId,
          itemId: ITEM_ID,
          quantity: '10',
          unitCostBase: '150000',
          valueBase: '1500000',
        },
      ],
    });

    // The second invoice blends into the average: (10 x 150,000 + 10 x 75,000)
    // / 20 = 112,500.
    const second = await confirmedInvoice('10', '50');
    await waitFor(
      () => invoiceState(second.invoiceId),
      (row) => row.inventoryStatus === 'APPLIED',
      'inventory to apply the second invoice',
    );
    const blended = await waitFor(
      balanceState,
      (row) => row !== null && row.onHand.toString() === '20',
      'the second movement',
    );
    expect(blended!.avgCostBase.toString()).toBe('112500');
  });

  it('does not repeat a movement when the same event is delivered twice', async () => {
    const invoice = await confirmedInvoice('2', '10');
    await waitFor(
      () => invoiceState(invoice.invoiceId),
      (row) => row.inventoryStatus === 'APPLIED',
      'the first delivery',
    );
    const before = await balanceState();

    // Re-publish the SAME envelope (same id): processed_messages dedupes it.
    const row = await procurementPrisma.outboxEvent.findFirstOrThrow({
      where: { aggregateId: invoice.invoiceId, type: PROCUREMENT_PURCHASE_INVOICE_CONFIRMED_EVENT },
    });
    const envelope: EventEnvelope = {
      id: row.id,
      type: row.type,
      version: row.version,
      occurredAt: row.occurredAt.toISOString(),
      producer: 'procurement',
      correlationId: (row.headers as { correlationId: string }).correlationId,
      actor: {},
      data: row.payload as Record<string, unknown>,
    };
    channel.publish(
      EVENTS_EXCHANGE,
      envelope.type,
      Buffer.from(JSON.stringify(envelope), 'utf8'),
      { persistent: true },
    );
    await new Promise((resolve) => setTimeout(resolve, 1_000));

    const after = await balanceState();
    expect(after!.onHand.toString()).toBe(before!.onHand.toString());
    expect(
      await inventoryPrisma.stockMovement.count({
        where: { sourceId: invoice.invoiceId },
      }),
    ).toBe(1);
    const processed = await inventoryPrisma.$queryRawUnsafe<
      Array<{ count: bigint }>
    >(
      `SELECT COUNT(*)::bigint AS count FROM processed_messages
        WHERE consumer = 'inventory-purchase-invoice' AND message_id = $1::uuid`,
      row.id,
    );
    expect(processed[0].count).toBe(1n);
  });

  it('rejects the reversal of a cancelled invoice whose stock was already consumed', async () => {
    seq += 1;
    const created = await invoices.create({
      actor: ACTOR,
      supplierId,
      supplierInvoiceNo: `INT-STRICT-${seq}`,
      invoiceDate: '2026-04-02',
      currency: 'USD',
      fxRate: '1500',
      lines: [{ itemId: ITEM_STRICT_ID, quantity: '5', unitPrice: '10' }],
    });
    if (!created.ok) throw new Error('create failed');
    const confirmed = await invoices.confirm({
      actor: ACTOR,
      invoiceId: created.invoice.invoiceId,
    });
    if (!confirmed.ok) throw new Error('confirm failed');
    await waitFor(
      () => invoiceState(confirmed.invoice.invoiceId),
      (row) => row.inventoryStatus === 'APPLIED',
      'the strict purchase to apply',
    );

    // The stock is consumed, so reversing the purchase would go negative and
    // the item forbids it.
    const outbox = new OutboxService();
    await inventoryPrisma.$transaction((tx) =>
      new StockEngine(outbox).apply(tx, [
        {
          itemId: ITEM_STRICT_ID,
          type: 'SALE',
          quantity: '-5',
          sourceType: 'SALES_INVOICE',
          sourceId: '0190f0aa-0000-7000-8000-0000000000d1',
          sourceLineId: '0190f0aa-0000-7000-8000-0000000000d2',
          seq: 1,
          businessDate: '2026-04-03',
        },
      ]),
    );

    const cancelled = await invoices.cancel({
      actor: ACTOR,
      invoiceId: confirmed.invoice.invoiceId,
      reason: 'consumed already',
    });
    expect(cancelled.ok).toBe(true);

    await waitFor(
      () => invoiceState(confirmed.invoice.invoiceId),
      (row) => row.inventoryStatus === 'FAILED',
      'the rejection',
    );
    const failed = await invoiceState(confirmed.invoice.invoiceId);
    expect(failed.inventoryError).toContain(ITEM_STRICT_ID);
    expect(failed.inventoryError).toContain('requested -5');

    const rejected = await inventoryPrisma.outboxEvent.findMany({
      where: {
        type: 'inventory.movements-rejected.v1',
        aggregateId: confirmed.invoice.invoiceId,
      },
    });
    expect(rejected).toHaveLength(1);
  });

  it('completes the processing after inventory was stopped and started again', async () => {
    // Stop inventory's consumer only: procurement keeps confirming invoices.
    const tag = consumerTags[0];
    await purchaseConsumer.stop(tag);
    consumerTags[0] = '';

    const invoice = await confirmedInvoice('3', '20');
    await new Promise((resolve) => setTimeout(resolve, 1_000));

    const during = await invoiceState(invoice.invoiceId);
    expect(during.inventoryStatus).toBe('PENDING');
    expect(
      await inventoryPrisma.stockMovement.count({
        where: { sourceId: invoice.invoiceId },
      }),
    ).toBe(0);

    // "Restart": the queue is durable, so the event is still there.
    consumerTags[0] = await purchaseConsumer.start();
    await waitFor(
      () => invoiceState(invoice.invoiceId),
      (row) => row.inventoryStatus === 'APPLIED',
      'the backlog to be processed after the restart',
    );
    expect(
      await inventoryPrisma.stockMovement.count({
        where: { sourceId: invoice.invoiceId },
      }),
    ).toBe(1);
  });
});
