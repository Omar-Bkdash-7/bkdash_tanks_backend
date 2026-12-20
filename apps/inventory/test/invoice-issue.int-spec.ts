import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  INVENTORY_MOVEMENTS_APPLIED_EVENT,
  INVENTORY_MOVEMENTS_REJECTED_EVENT,
  SALES_INVOICE_SUBMITTED_EVENT,
  makeEventEnvelope,
  type EventEnvelope,
} from '@bkdash/contracts';
import { OutboxService, type RawSqlClient } from '@bkdash/outbox';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';
import type { ConfirmChannel } from 'amqplib';

import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { SalesConsumer } from '../src/consumers/sales.consumer.js';
import { ReservationsService } from '../src/stock/reservations.service.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');
const ACTOR = { userId: '0190f0aa-0000-7000-8000-0000000000ee' };
const TODAY = '2026-03-02';
const HEAD = '0190f0aa-0000-7000-8000-';

let idCounter = 0;
function nextId(prefix: string): string {
  idCounter += 1;
  return `${HEAD}${prefix}${idCounter.toString(16).padStart(11, '0')}`;
}

/** The consumer's effect, callable without a broker (the apply step only). */
class TestableConsumer extends SalesConsumer {
  run(tx: RawSqlClient, envelope: EventEnvelope): Promise<void> {
    return this.apply(tx, envelope);
  }
}

/**
 * M4.7.1 verification of docs/tasks/m4.md (flow 1 of 13-flows.md): the sale
 * of a confirmed invoice through the real `inventory.sales` consumer —
 * `SALE` movements at the current average, the order's hold consumed (and the
 * rest left reserved), a shortage answered without touching anything, and a
 * republished event that sells the goods only once.
 */
describe('sales invoice issue (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let postgres: StartedPostgres;
  let consumer: TestableConsumer;

  const reservations = new ReservationsService();

  interface InvoiceFixture {
    invoiceId: string;
    orderId: string;
    orderLineId: string;
    invoiceLineId: string;
    itemId: string;
  }

  async function createItem(onHand: string, avgCost: string): Promise<string> {
    await prisma.unit.upsert({
      where: { code: 'CARTON' },
      update: {},
      create: { code: 'CARTON', name: 'Carton', kind: 'COUNT' },
    });
    const item = await prisma.item.create({
      data: {
        sku: `SALE-${idCounter}-${Date.now()}`,
        type: 'TRADED_GOOD',
        name: 'Sold item',
        unitCode: 'CARTON',
        allowNegative: false,
      },
    });
    await prisma.stockBalance.create({
      data: {
        itemId: item.id,
        onHand,
        avgCostBase: avgCost,
        valueBase: '0',
      },
    });
    return item.id;
  }

  /** A confirmed order whose stock is held, and the invoice written from it. */
  async function heldOrder(itemId: string, held: string): Promise<{
    orderId: string;
    orderLineId: string;
  }> {
    const orderId = nextId('a');
    const orderLineId = nextId('b');
    await prisma.$transaction(async (tx) => {
      const result = await reservations.reserve(tx, orderId, [
        { lineId: orderLineId, itemId, quantity: held },
      ]);
      if (result.shortages.length > 0) {
        throw new Error(`hold failed: ${JSON.stringify(result.shortages)}`);
      }
    });
    return { orderId, orderLineId };
  }

  function invoiceEnvelope(input: {
    invoiceId: string;
    orderId: string | null;
    lines: Array<{ lineId: string; orderLineId: string | null; itemId: string; quantity: string }>;
    id?: string;
  }): EventEnvelope {
    return makeEventEnvelope({
      ...(input.id === undefined ? {} : { id: input.id }),
      type: SALES_INVOICE_SUBMITTED_EVENT,
      version: 1,
      producer: 'sales',
      occurredAt: new Date().toISOString(),
      correlationId: newEventIdForTest(),
      actor: ACTOR,
      data: {
        invoiceId: input.invoiceId,
        invoiceNo: 'INV-2026-000001',
        orderId: input.orderId,
        customerId: '0190f0aa-0000-7000-8000-0000000000cc',
        currency: 'SYP',
        businessDate: TODAY,
        idempotencyKey: `INVOICE:${input.invoiceId}`,
        lines: input.lines,
      },
    });
  }

  function newEventIdForTest(): string {
    return nextId('c');
  }

  async function apply(envelope: EventEnvelope): Promise<void> {
    await prisma.$transaction(async (tx) => {
      await consumer.run(tx as unknown as RawSqlClient, envelope);
    });
  }

  function balanceOf(itemId: string) {
    return prisma.stockBalance.findUniqueOrThrow({ where: { itemId } });
  }

  function movementsOf(invoiceId: string) {
    return prisma.stockMovement.findMany({
      where: { sourceType: 'SALES_INVOICE', sourceId: invoiceId },
      orderBy: { id: 'asc' },
    });
  }

  function repliesOf(invoiceId: string) {
    return prisma.outboxEvent.findMany({
      where: { aggregateId: invoiceId },
      orderBy: { occurredAt: 'asc' },
    });
  }

  beforeAll(async () => {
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

    // The apply step takes no channel of its own; start()/the broker are not
    // part of what this suite verifies.
    consumer = new TestableConsumer({} as ConfirmChannel, {
      client: prisma,
      outbox: new OutboxService(),
    });
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  it('issues a sale, consumes the hold and reports the costs', async () => {
    const itemId = await createItem('10', '5');
    const { orderId, orderLineId } = await heldOrder(itemId, '4');
    const fixture: InvoiceFixture = {
      invoiceId: nextId('d'),
      orderId,
      orderLineId,
      invoiceLineId: nextId('e'),
      itemId,
    };

    await apply(
      invoiceEnvelope({
        invoiceId: fixture.invoiceId,
        orderId,
        lines: [
          {
            lineId: fixture.invoiceLineId,
            orderLineId,
            itemId,
            quantity: '3',
          },
        ],
      }),
    );

    // Out at the current average: 3 x 5.
    const movements = await movementsOf(fixture.invoiceId);
    expect(movements).toHaveLength(1);
    expect(movements[0]).toMatchObject({
      type: 'SALE',
      sourceType: 'SALES_INVOICE',
      sourceId: fixture.invoiceId,
      sourceLineId: fixture.invoiceLineId,
      idempotencyKey: `SALES_INVOICE:${fixture.invoiceId}:${fixture.invoiceLineId}:1`,
    });
    expect(movements[0]?.quantity.toString()).toBe('-3');
    expect(movements[0]?.unitCostBase.toString()).toBe('5');
    expect(movements[0]?.valueBase.toString()).toBe('-15');
    expect(movements[0]?.balanceAfter.toString()).toBe('7');
    expect(movements[0]?.avgCostAfter.toString()).toBe('5');

    const balance = await balanceOf(itemId);
    expect(balance.onHand.toString()).toBe('7');
    // Three of the four held cartons are gone; one is still promised.
    expect(balance.reserved.toString()).toBe('1');

    const hold = await prisma.stockReservation.findFirstOrThrow({
      where: { sourceId: orderId },
    });
    expect(hold.consumedQty.toString()).toBe('3');
    expect(hold.releasedQty.toString()).toBe('0');
    expect(hold.status).toBe('ACTIVE');

    const replies = await repliesOf(fixture.invoiceId);
    expect(replies).toHaveLength(1);
    expect(replies[0]?.type).toBe(INVENTORY_MOVEMENTS_APPLIED_EVENT);
    expect(replies[0]?.aggregateType).toBe('StockMovement');
    expect(replies[0]?.payload).toMatchObject({
      sourceType: 'SALES_INVOICE',
      sourceId: fixture.invoiceId,
      lines: [
        {
          lineId: fixture.invoiceLineId,
          itemId,
          quantity: '-3',
          unitCostBase: '5',
          valueBase: '-15',
        },
      ],
      totalValueBase: '-15',
    });
  });

  it('refuses stock promised to another order and writes nothing', async () => {
    const itemId = await createItem('5', '4');
    await heldOrder(itemId, '5');
    const invoiceId = nextId('f');
    const invoiceLineId = nextId('1');

    await apply(
      invoiceEnvelope({
        invoiceId,
        orderId: null,
        lines: [
          { lineId: invoiceLineId, orderLineId: null, itemId, quantity: '2' },
        ],
      }),
    );

    expect(await movementsOf(invoiceId)).toHaveLength(0);
    const balance = await balanceOf(itemId);
    expect(balance.onHand.toString()).toBe('5');
    expect(balance.reserved.toString()).toBe('5');

    const replies = await repliesOf(invoiceId);
    expect(replies).toHaveLength(1);
    expect(replies[0]?.type).toBe(INVENTORY_MOVEMENTS_REJECTED_EVENT);
    expect(replies[0]?.payload).toMatchObject({
      sourceType: 'SALES_INVOICE',
      sourceId: invoiceId,
      reasons: [{ itemId, requested: '2', available: '0' }],
    });
  });

  it('consumes the whole hold and completes it', async () => {
    const itemId = await createItem('6', '3');
    const { orderId, orderLineId } = await heldOrder(itemId, '2');
    const invoiceId = nextId('2');
    const invoiceLineId = nextId('3');

    await apply(
      invoiceEnvelope({
        invoiceId,
        orderId,
        lines: [
          { lineId: invoiceLineId, orderLineId, itemId, quantity: '2' },
        ],
      }),
    );

    const hold = await prisma.stockReservation.findFirstOrThrow({
      where: { sourceId: orderId },
    });
    expect(hold.consumedQty.toString()).toBe('2');
    expect(hold.status).toBe('COMPLETED');
    expect(hold.completedAt).not.toBeNull();
    const balance = await balanceOf(itemId);
    expect(balance.onHand.toString()).toBe('4');
    expect(balance.reserved.toString()).toBe('0');
  });

  it('answers a republished event from the ledger without selling twice', async () => {
    const itemId = await createItem('8', '2');
    const { orderId, orderLineId } = await heldOrder(itemId, '8');
    const invoiceId = nextId('4');
    const invoiceLineId = nextId('5');
    const lines = [
      { lineId: invoiceLineId, orderLineId, itemId, quantity: '5' },
    ];

    await apply(invoiceEnvelope({ invoiceId, orderId, lines }));
    const first = await balanceOf(itemId);
    expect(first.onHand.toString()).toBe('3');
    expect(first.reserved.toString()).toBe('3');

    // M4.7.2's monitor republishes the same invoice under a NEW event id.
    await apply(invoiceEnvelope({ invoiceId, orderId, lines }));

    expect(await movementsOf(invoiceId)).toHaveLength(1);
    const second = await balanceOf(itemId);
    expect(second.onHand.toString()).toBe('3');
    expect(second.reserved.toString()).toBe('3');
    const hold = await prisma.stockReservation.findFirstOrThrow({
      where: { sourceId: orderId },
    });
    expect(hold.consumedQty.toString()).toBe('5');

    // The republish still answers, with the costs already in the ledger.
    const replies = await repliesOf(invoiceId);
    expect(replies).toHaveLength(2);
    expect(replies[1]?.type).toBe(INVENTORY_MOVEMENTS_APPLIED_EVENT);
    expect(replies[1]?.payload).toMatchObject({
      sourceType: 'SALES_INVOICE',
      sourceId: invoiceId,
      lines: [
        {
          lineId: invoiceLineId,
          itemId,
          quantity: '-5',
          unitCostBase: '2',
          valueBase: '-10',
        },
      ],
      totalValueBase: '-10',
    });
  });
});
