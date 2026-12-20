import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  INVENTORY_MOVEMENTS_APPLIED_EVENT,
  SALES_INVOICE_CANCELLED_EVENT,
  SALES_RETURN_CONFIRMED_EVENT,
  makeEventEnvelope,
  type EventEnvelope,
} from '@bkdash/contracts';
import { OutboxService, type RawSqlClient } from '@bkdash/outbox';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';
import type { ConfirmChannel } from 'amqplib';

import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { SalesConsumer } from '../src/consumers/sales.consumer.js';
import { StockEngine } from '../src/stock/stock-engine.js';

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
 * M4.9 on the inventory side (docs/tasks/m4.md): cancelling an invoice reverses
 * every `SALE` it wrote through `reversalOfId`, so the goods come back at the
 * cost they left at, and a confirmed return restocks its `RESTOCK` lines only —
 * a `SCRAP` line moves nothing. `RESTOCK` is idempotent per return line, so a
 * redelivery under a new event id adds nothing.
 */
describe('sales cancellation and returns in inventory (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let postgres: StartedPostgres;
  let consumer: TestableConsumer;
  let engine: StockEngine;

  async function createItem(onHand: string, avgCost: string): Promise<string> {
    await prisma.unit.upsert({
      where: { code: 'CARTON' },
      update: {},
      create: { code: 'CARTON', name: 'Carton', kind: 'COUNT' },
    });
    const item = await prisma.item.create({
      data: {
        sku: `RET-${idCounter}-${Date.now()}`,
        type: 'TRADED_GOOD',
        name: 'Returned item',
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

  /** The `SALE` movement the invoice wrote, straight through the engine. */
  async function sell(
    invoiceId: string,
    lineId: string,
    itemId: string,
    quantity: string,
  ): Promise<string> {
    const applied = await prisma.$transaction(async (tx) => {
      const result = await engine.apply(tx, [
        {
          itemId,
          type: 'SALE',
          quantity,
          sourceType: 'SALES_INVOICE',
          sourceId: invoiceId,
          sourceLineId: lineId,
          seq: 1,
          businessDate: TODAY,
        },
      ]);
      return result.applied[0];
    });
    if (applied === undefined) {
      throw new Error('the sale moved nothing');
    }
    return applied.id;
  }

  function cancelEnvelope(input: {
    invoiceId: string;
    lines: Array<{ lineId: string; itemId: string; quantity: string }>;
    id?: string;
  }): EventEnvelope {
    return makeEventEnvelope({
      ...(input.id === undefined ? {} : { id: input.id }),
      type: SALES_INVOICE_CANCELLED_EVENT,
      version: 1,
      producer: 'sales',
      occurredAt: new Date().toISOString(),
      correlationId: nextId('c'),
      actor: ACTOR,
      data: {
        invoiceId: input.invoiceId,
        invoiceNo: 'INV-2026-000001',
        reason: 'cancelled',
        businessDate: TODAY,
        lines: input.lines.map((line) => ({
          ...line,
          unitCostBase: '3000',
        })),
      },
    });
  }

  function returnEnvelope(input: {
    returnId: string;
    invoiceId: string;
    lines: Array<{
      lineId: string;
      itemId: string;
      quantity: string;
      condition: 'RESTOCK' | 'SCRAP';
    }>;
    id?: string;
  }): EventEnvelope {
    return makeEventEnvelope({
      ...(input.id === undefined ? {} : { id: input.id }),
      type: SALES_RETURN_CONFIRMED_EVENT,
      version: 1,
      producer: 'sales',
      occurredAt: new Date().toISOString(),
      correlationId: nextId('c'),
      actor: ACTOR,
      data: {
        returnId: input.returnId,
        returnNo: 'RET-2026-000001',
        invoiceId: input.invoiceId,
        customerId: nextId('f'),
        currency: 'SYP',
        businessDate: TODAY,
        totalBase: '5000',
        lines: input.lines.map((line) => ({
          ...line,
          invoiceLineId: nextId('b'),
          unitCostBase: '1000',
        })),
      },
    });
  }

  async function apply(envelope: EventEnvelope): Promise<void> {
    await prisma.$transaction(async (tx) => {
      await consumer.run(tx as unknown as RawSqlClient, envelope);
    });
  }

  function balanceOf(itemId: string) {
    return prisma.stockBalance.findUniqueOrThrow({ where: { itemId } });
  }

  function movementsOf(sourceType: 'SALES_INVOICE' | 'SALES_RETURN', sourceId: string) {
    return prisma.stockMovement.findMany({
      where: { sourceType, sourceId },
      orderBy: { id: 'asc' },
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

    const outbox = new OutboxService();
    engine = new StockEngine(outbox);
    consumer = new TestableConsumer({} as ConfirmChannel, {
      client: prisma,
      outbox,
      engine,
    });
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  it('restocks a cancelled invoice at the cost the goods left at', async () => {
    const itemId = await createItem('10', '3000');
    const invoiceId = nextId('d');
    const lineId = nextId('b');
    const saleId = await sell(invoiceId, lineId, itemId, '-2');
    expect((await balanceOf(itemId)).onHand.toString()).toBe('8');

    await apply(
      cancelEnvelope({
        invoiceId,
        lines: [{ lineId, itemId, quantity: '2' }],
      }),
    );

    const movements = await movementsOf('SALES_INVOICE', invoiceId);
    // 05-inventory.md: a reversal has the original's type and the opposite
    // sign — the goods return as a positive `SALE` that points at its original.
    expect(movements.map((movement) => movement.type)).toEqual([
      'SALE',
      'SALE',
    ]);
    expect(movements[1]).toMatchObject({
      reversalOfId: saleId,
      sourceLineId: lineId,
    });
    expect(movements[1]?.quantity.toString()).toBe('2');
    expect(movements[1]?.unitCostBase.toString()).toBe('3000');

    const balance = await balanceOf(itemId);
    expect(balance.onHand.toString()).toBe('10');
    expect(balance.valueBase.toString()).toBe('30000');
  });

  it('restocks only the RESTOCK lines of a return', async () => {
    const itemId = await createItem('5', '1000');
    const returnId = nextId('e');
    const restockLine = nextId('b');
    const scrapLine = nextId('b');

    await apply(
      returnEnvelope({
        returnId,
        invoiceId: nextId('d'),
        lines: [
          { lineId: restockLine, itemId, quantity: '2', condition: 'RESTOCK' },
          { lineId: scrapLine, itemId, quantity: '3', condition: 'SCRAP' },
        ],
      }),
    );

    const movements = await movementsOf('SALES_RETURN', returnId);
    expect(movements).toHaveLength(1);
    expect(movements[0]).toMatchObject({
      type: 'SALE_RETURN',
      sourceLineId: restockLine,
    });
    expect(movements[0]?.quantity.toString()).toBe('2');
    expect((await balanceOf(itemId)).onHand.toString()).toBe('7');

    const replies = await prisma.outboxEvent.findMany({
      where: { aggregateId: returnId, type: INVENTORY_MOVEMENTS_APPLIED_EVENT },
    });
    expect(replies).toHaveLength(1);
    expect(replies[0]?.payload).toMatchObject({
      sourceType: 'SALES_RETURN',
      sourceId: returnId,
      lines: [{ lineId: restockLine, quantity: '2' }],
    });
  });

  it('moves the goods once when the same return is delivered again', async () => {
    const itemId = await createItem('5', '1000');
    const returnId = nextId('e');
    const lineId = nextId('b');
    const envelope = returnEnvelope({
      returnId,
      invoiceId: nextId('d'),
      lines: [{ lineId, itemId, quantity: '2', condition: 'RESTOCK' }],
    });

    await apply(envelope);
    await apply(
      returnEnvelope({
        returnId,
        invoiceId: nextId('d'),
        lines: [{ lineId, itemId, quantity: '2', condition: 'RESTOCK' }],
      }),
    );

    expect(await movementsOf('SALES_RETURN', returnId)).toHaveLength(1);
    expect((await balanceOf(itemId)).onHand.toString()).toBe('7');
  });

  it('answers a republished return from the ledger without moving the goods', async () => {
    const itemId = await createItem('5', '1000');
    const returnId = nextId('e');
    const lineId = nextId('b');
    const invoiceId = nextId('d');

    await apply(
      returnEnvelope({
        returnId,
        invoiceId,
        lines: [{ lineId, itemId, quantity: '2', condition: 'RESTOCK' }],
      }),
    );
    // M4.9.1's retry: a new event id, the same return.
    await apply(
      returnEnvelope({
        returnId,
        invoiceId,
        lines: [{ lineId, itemId, quantity: '2', condition: 'RESTOCK' }],
      }),
    );

    expect(await movementsOf('SALES_RETURN', returnId)).toHaveLength(1);
    expect((await balanceOf(itemId)).onHand.toString()).toBe('7');

    // The reply is repeated from the ledger, so sales can settle on APPLIED
    // instead of waiting for an answer that will never come.
    const replies = await prisma.outboxEvent.findMany({
      where: {
        aggregateId: returnId,
        type: INVENTORY_MOVEMENTS_APPLIED_EVENT,
      },
      orderBy: { occurredAt: 'asc' },
    });
    expect(replies).toHaveLength(2);
    expect(replies[1]?.payload).toMatchObject({
      sourceType: 'SALES_RETURN',
      sourceId: returnId,
      totalValueBase: '2000',
      lines: [
        {
          lineId,
          itemId,
          quantity: '2',
          unitCostBase: '1000',
          valueBase: '2000',
        },
      ],
    });
  });
});
