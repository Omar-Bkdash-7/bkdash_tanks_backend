import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  EVENTS_EXCHANGE,
  INVENTORY_RESERVATION_APPLIED_EVENT,
  INVENTORY_RESERVATION_REJECTED_EVENT,
  type EventEnvelope,
} from '@bkdash/contracts';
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

import { PrismaModule as SalesPrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService as SalesPrisma } from '../src/prisma/prisma.service.js';
import { OrderService } from '../src/orders/order.service.js';
import type {
  OrderItemOutcome,
  OrderItemsResolver,
} from '../src/pricing/order-items-resolver.js';
import { InventoryEventsConsumer } from '../src/consumers/inventory-events.consumer.js';
import { PrismaModule as InventoryPrismaModule } from '../../inventory/src/prisma/prisma.module.js';
import { PrismaService as InventoryPrisma } from '../../inventory/src/prisma/prisma.service.js';
import { SalesConsumer } from '../../inventory/src/consumers/sales.consumer.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');
const ACTOR = { userId: '0190f0aa-0000-7000-8000-0000000000ee' };
const ITEM_A = '0190f0aa-0000-7000-8000-0000000a0001';
const ITEM_B = '0190f0aa-0000-7000-8000-0000000a0002';
const TODAY = '2026-03-02';

configureMoney({
  base: { code: 'SYP', decimals: 0 },
  secondary: { code: 'USD', decimals: 2 },
});

/**
 * M4.5 verification (docs/tasks/m4.md): the confirmed → reserved →
 * (cancelled → released) round trip over TWO databases and RabbitMQ.
 *
 * Wiring is the production one: sales' outbox publishes `order.confirmed` and
 * `order.cancelled` to `inventory.sales`, inventory's outbox answers on
 * `sales.inventory`, and the two consumers are the real classes with their
 * real idempotent transactions.
 */
describe('sales order to stock reservation (cross-service integration)', () => {
  let inventoryDb: StartedPostgres;
  let salesDb: StartedPostgres;
  let rabbit: StartedRabbitMq;
  let inventoryPrisma: InventoryPrisma;
  let salesPrisma: SalesPrisma;
  let channel: Channel;
  let confirmChannel: ConfirmChannel;
  let connection: ChannelModel;
  let workers: OutboxWorker[] = [];
  let salesApp: INestApplication;
  let inventoryApp: INestApplication;
  let consumerTags: string[] = [];
  let orderConsumer: SalesConsumer;
  let inventoryEvents: InventoryEventsConsumer;
  let orders: OrderService;
  let customerId: string;

  const items = new Map<string, OrderItemOutcome>();
  const resolver: OrderItemsResolver = {
    resolve: (itemId: string) =>
      Promise.resolve(items.get(itemId) ?? { ok: false, reason: 'not_found' }),
  };

  function migrate(app: 'inventory' | 'sales', url: string): void {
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

  function orderState(orderId: string) {
    return salesPrisma.salesOrder.findUniqueOrThrow({ where: { id: orderId } });
  }

  function reservedOf(itemId: string) {
    return inventoryPrisma.stockBalance.findUniqueOrThrow({
      where: { itemId },
    });
  }

  async function confirmedOrder(itemId: string, quantity: string) {
    const created = await orders.create({
      actor: ACTOR,
      source: 'STAFF',
      customerId,
      currency: 'USD',
      fxRate: '15000',
      orderDate: TODAY,
      deliveryMethod: 'PICKUP',
      lines: [{ itemId, quantity }],
    });
    if (!created.ok) {
      throw new Error(`create failed: ${created.reason}`);
    }
    const confirmed = await orders.confirm({
      actor: ACTOR,
      orderId: created.order.orderId,
    });
    if (!confirmed.ok) {
      throw new Error(`confirm failed: ${confirmed.reason}`);
    }
    return confirmed.order.orderId;
  }

  beforeAll(async () => {
    inventoryDb = await startPostgres();
    salesDb = await startPostgres();
    rabbit = await startRabbitMq();
    migrate('inventory', inventoryDb.url);
    migrate('sales', salesDb.url);

    const salesModule = await Test.createTestingModule({
      imports: [SalesPrismaModule.forRoot({ url: salesDb.url })],
    }).compile();
    salesApp = salesModule.createNestApplication();
    await salesApp.init();
    salesPrisma = salesModule.get(SalesPrisma);

    const inventoryModule = await Test.createTestingModule({
      imports: [InventoryPrismaModule.forRoot({ url: inventoryDb.url })],
    }).compile();
    inventoryApp = inventoryModule.createNestApplication();
    await inventoryApp.init();
    inventoryPrisma = inventoryModule.get(InventoryPrisma);

    await inventoryPrisma.unit.create({
      data: { code: 'CARTON', name: 'Carton', kind: 'COUNT' },
    });
    for (const itemId of [ITEM_A, ITEM_B]) {
      await inventoryPrisma.item.create({
        data: {
          id: itemId,
          sku: `ORD-${itemId.slice(-1)}`,
          type: 'TRADED_GOOD',
          name: `Order item ${itemId.slice(-1)}`,
          unitCode: 'CARTON',
          allowNegative: false,
        },
      });
    }
    // Five cartons on hand: order A takes three, order B cannot take five.
    await inventoryPrisma.stockBalance.create({
      data: { itemId: ITEM_A, onHand: '5', avgCostBase: '4', valueBase: '20' },
    });

    const retail = await salesPrisma.priceList.create({
      data: { code: 'RETAIL', name: 'Retail', isDefault: true },
    });
    for (const itemId of [ITEM_A, ITEM_B]) {
      await salesPrisma.priceListItem.create({
        data: {
          priceListId: retail.id,
          itemId,
          itemSku: `ORD-${itemId.slice(-1)}`,
          itemName: `Order item ${itemId.slice(-1)}`,
          currency: 'USD',
          minQty: '1',
          unitPrice: '10.00',
        },
      });
      items.set(itemId, {
        ok: true,
        item: {
          itemId,
          sku: `ORD-${itemId.slice(-1)}`,
          name: `Order item ${itemId.slice(-1)}`,
          unitCode: 'CARTON',
        },
      });
    }
    const customer = await salesPrisma.customer.create({
      data: {
        code: 'C-0001',
        type: 'RETAIL',
        name: 'Al Noor Trading',
        status: 'ACTIVE',
      },
    });
    customerId = customer.id;

    orders = new OrderService({
      prisma: salesPrisma,
      outbox: new OutboxService(),
      items: resolver,
      timeZone: 'Asia/Damascus',
    });

    connection = await amqp.connect(rabbit.url);
    channel = await connection.createChannel();
    confirmChannel = await connection.createConfirmChannel();

    await setupTopology(confirmChannel, {
      bindings: [
        {
          consumer: 'inventory',
          producer: 'sales',
          patterns: [...SalesConsumer.patterns],
        },
        {
          consumer: 'sales',
          producer: 'inventory',
          patterns: [...InventoryEventsConsumer.patterns],
        },
      ],
      retryDelaysMs: [100, 200, 300],
    });

    const publisher = new EventPublisher({ channel: confirmChannel });
    for (const client of [inventoryPrisma, salesPrisma]) {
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
    orderConsumer = new SalesConsumer(confirmChannel, {
      client: inventoryPrisma,
      outbox,
    });
    inventoryEvents = new InventoryEventsConsumer(confirmChannel, {
      client: salesPrisma,
    });

    consumerTags = [
      await orderConsumer.start(),
      await inventoryEvents.start(),
    ];
  }, 240_000);

  afterAll(async () => {
    for (const worker of workers) {
      await worker.stop().catch(() => undefined);
    }
    for (const [index, consumer] of [
      orderConsumer,
      inventoryEvents,
    ].entries()) {
      const tag = consumerTags[index];
      if (tag) await consumer.stop(tag).catch(() => undefined);
    }
    // Let the consumer's in-flight transaction finish before the channels go.
    await new Promise((resolve) => setTimeout(resolve, 500));
    await channel?.close().catch(() => undefined);
    await confirmChannel?.close().catch(() => undefined);
    await connection?.close().catch(() => undefined);
    await salesApp?.close();
    await inventoryApp?.close();
    await rabbit?.stop();
    await salesDb?.stop();
    await inventoryDb?.stop();
  }, 120_000);

  it('holds the stock of a confirmed order and reports it back', async () => {
    const orderId = await confirmedOrder(ITEM_A, '3');

    await waitFor(
      () => orderState(orderId),
      (row) => row.reservationStatus === 'APPLIED',
      'sales to learn the order is reserved',
    );
    const balance = await reservedOf(ITEM_A);
    expect(balance.onHand.toString()).toBe('5');
    expect(balance.reserved.toString()).toBe('3');

    const reservation = await inventoryPrisma.stockReservation.findFirstOrThrow({
      where: { sourceId: orderId },
    });
    expect(reservation.status).toBe('ACTIVE');
    expect(reservation.quantity.toString()).toBe('3');

    const applied = await inventoryPrisma.outboxEvent.findMany({
      where: {
        type: INVENTORY_RESERVATION_APPLIED_EVENT,
        aggregateId: orderId,
      },
    });
    expect(applied).toHaveLength(1);
    expect(applied[0].payload).toMatchObject({
      orderId,
      lines: [
        {
          lineId: reservation.sourceLineId,
          quantity: '3',
        },
      ],
    });
  });

  it('rejects the second order for more than what is still available', async () => {
    const orderId = await confirmedOrder(ITEM_A, '5');

    await waitFor(
      () => orderState(orderId),
      (row) => row.reservationStatus === 'FAILED',
      'sales to learn the order was refused',
    );
    // The order itself stays confirmed: only its stock is missing.
    expect((await orderState(orderId)).status).toBe('CONFIRMED');
    expect((await reservedOf(ITEM_A)).reserved.toString()).toBe('3');
    expect(
      await inventoryPrisma.stockReservation.count({
        where: { sourceId: orderId },
      }),
    ).toBe(0);

    const rejected = await inventoryPrisma.outboxEvent.findMany({
      where: {
        type: INVENTORY_RESERVATION_REJECTED_EVENT,
        aggregateId: orderId,
      },
    });
    expect(rejected).toHaveLength(1);
    expect(rejected[0].payload).toMatchObject({
      orderId,
      reasons: [{ itemId: ITEM_A, requested: '5', available: '2' }],
    });
  });

  it('releases the hold when the order is cancelled, and the stock is sellable again', async () => {
    const first = await salesPrisma.salesOrder.findFirstOrThrow({
      where: { reservationStatus: 'APPLIED' },
    });
    const cancelled = await orders.cancel({
      actor: ACTOR,
      orderId: first.id,
      reason: 'customer changed their mind',
    });
    expect(cancelled.ok).toBe(true);

    const released = await waitFor(
      () => reservedOf(ITEM_A),
      (row) => row.reserved.toString() === '0',
      'the hold to be released',
    );
    expect(released.onHand.toString()).toBe('5');
    const reservation = await inventoryPrisma.stockReservation.findFirstOrThrow({
      where: { sourceId: first.id },
    });
    expect(reservation.status).toBe('COMPLETED');
    expect(reservation.releasedQty.toString()).toBe('3');

    // The full five cartons are available to the next order again.
    const retry = await confirmedOrder(ITEM_A, '5');
    await waitFor(
      () => orderState(retry),
      (row) => row.reservationStatus === 'APPLIED',
      'the retry to be reserved',
    );
    expect((await reservedOf(ITEM_A)).reserved.toString()).toBe('5');
  });

  it('answers a redelivered confirmation without holding the stock twice', async () => {
    const order = await salesPrisma.salesOrder.findFirstOrThrow({
      where: { reservationStatus: 'APPLIED', status: 'CONFIRMED' },
    });
    const row = await salesPrisma.outboxEvent.findFirstOrThrow({
      where: { aggregateId: order.id, type: 'sales.order.confirmed.v1' },
    });
    const envelope: EventEnvelope = {
      id: row.id,
      type: row.type,
      version: row.version,
      occurredAt: row.occurredAt.toISOString(),
      producer: 'sales',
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

    expect((await reservedOf(ITEM_A)).reserved.toString()).toBe('5');
    expect(
      await inventoryPrisma.stockReservation.count({
        where: { sourceId: order.id },
      }),
    ).toBe(1);
  });
});
