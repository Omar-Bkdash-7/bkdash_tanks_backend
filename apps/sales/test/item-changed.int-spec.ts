import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  INVENTORY_ITEM_CHANGED_EVENT,
  makeEventEnvelope,
} from '@bkdash/contracts';
import { EventPublisher, setupTopology } from '@bkdash/messaging';
import {
  startPostgres,
  startRabbitMq,
  type StartedPostgres,
  type StartedRabbitMq,
} from '@bkdash/testing';
import * as amqp from 'amqplib';
import type { Channel, ChannelModel, ConfirmChannel } from 'amqplib';

import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { InventoryEventsConsumer } from '../src/consumers/inventory-events.consumer.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');
const ITEM = '0190f0aa-0000-7000-8000-0000000000c1';

/**
 * M4.2 verification of docs/tasks/m4.md: "an item rename shows in price list
 * items". A real `inventory.item.changed.v1` travels over RabbitMQ, the
 * consumer rewrites the snapshot on the item's rows in every list, and a
 * redelivery of the same event changes nothing (processed_messages).
 */
describe('sales item-changed consumer (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let postgres: StartedPostgres;
  let rabbit: StartedRabbitMq;
  let connection: ChannelModel;
  let channel: Channel;
  let confirmChannel: ConfirmChannel;
  let consumer: InventoryEventsConsumer;
  let tag: string;
  let publisher: EventPublisher;

  function migrate(): void {
    const result = spawnSync(
      process.execPath,
      ['scripts/prisma-loop.mjs', 'migrate-deploy', 'sales'],
      {
        cwd: repoRoot,
        env: { ...process.env, SALES_DATABASE_URL: postgres.url },
        encoding: 'utf8',
      },
    );
    if (result.status !== 0) {
      throw new Error(
        `prisma-loop sales failed:\n${result.stdout}\n${result.stderr}`,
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

  function itemChanged(sku: string, name: string) {
    return makeEventEnvelope({
      type: INVENTORY_ITEM_CHANGED_EVENT,
      version: 1,
      producer: 'inventory',
      occurredAt: new Date().toISOString(),
      correlationId: randomUUID(),
      actor: {},
      data: {
        itemId: ITEM,
        changeType: 'UPDATED',
        sku,
        name,
        type: 'FINISHED_GOOD',
        unitCode: 'PCS',
      },
    });
  }

  beforeAll(async () => {
    postgres = await startPostgres();
    migrate();

    const moduleRef = await Test.createTestingModule({
      imports: [PrismaModule.forRoot({ url: postgres.url })],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);

    rabbit = await startRabbitMq();
    connection = await amqp.connect(rabbit.url);
    channel = await connection.createChannel();
    confirmChannel = await connection.createConfirmChannel();

    await setupTopology(confirmChannel, {
      bindings: [
        {
          consumer: 'sales',
          producer: 'inventory',
          patterns: [...InventoryEventsConsumer.patterns],
        },
      ],
      retryDelaysMs: [100, 200, 300],
    });

    publisher = new EventPublisher({ channel: confirmChannel });
    consumer = new InventoryEventsConsumer(confirmChannel, { client: prisma });
    tag = await consumer.start();
  }, 180_000);

  afterAll(async () => {
    if (tag) await consumer?.stop(tag).catch(() => undefined);
    // A consumer's channel needs a moment before the channel closes (the M3.5
    // cross-service lesson).
    await new Promise((resolve) => setTimeout(resolve, 500));
    await channel?.close().catch(() => undefined);
    await confirmChannel?.close().catch(() => undefined);
    await connection?.close().catch(() => undefined);
    await app?.close();
    await rabbit?.stop();
    await postgres?.stop();
  }, 120_000);

  it('refreshes the SKU and name in every list that prices the item', async () => {
    await prisma.priceList.create({
      data: {
        code: 'RETAIL',
        name: 'Retail',
        isDefault: true,
        items: {
          create: [
            {
              itemId: ITEM,
              itemSku: 'TANK-OLD',
              itemName: 'Old tank name',
              currency: 'USD',
              minQty: '1',
              unitPrice: '100',
            },
            {
              itemId: ITEM,
              itemSku: 'TANK-OLD',
              itemName: 'Old tank name',
              currency: 'USD',
              minQty: '10',
              unitPrice: '95',
            },
          ],
        },
      },
    });
    await prisma.priceList.create({
      data: {
        code: 'WHOLESALE',
        name: 'Wholesale',
        items: {
          create: [
            {
              itemId: ITEM,
              itemSku: 'TANK-OLD',
              itemName: 'Old tank name',
              currency: 'SYP',
              minQty: '1',
              unitPrice: '900000',
            },
          ],
        },
      },
    });

    const event = itemChanged('TANK-NEW', 'Renamed tank');
    await publisher.publish(event);

    const rows = await waitFor(
      () => prisma.priceListItem.findMany({ where: { itemId: ITEM } }),
      (value) => value.every((row) => row.itemSku === 'TANK-NEW'),
      'the snapshot to refresh',
    );
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.itemName === 'Renamed tank')).toBe(true);
    // The price itself is untouched: a rename is not a price decision.
    expect(rows.map((row) => row.unitPrice.toString()).sort()).toEqual([
      '100',
      '900000',
      '95',
    ]);
  });

  it('applies a redelivered event once, and a new event again', async () => {
    const event = itemChanged('TANK-NEW', 'Renamed tank');
    await publisher.publish(event);
    await publisher.publish(event);
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect(
      await prisma.processedMessage.count({
        where: { consumer: 'sales-inventory-events', messageId: event.id },
      }),
    ).toBe(1);

    const next = itemChanged('TANK-V3', 'Third name');
    await publisher.publish(next);
    await waitFor(
      () => prisma.priceListItem.findMany({ where: { itemId: ITEM } }),
      (value) => value.every((row) => row.itemName === 'Third name'),
      'the second rename',
    );
    // Three distinct events have been applied in this file (A, B and C); the
    // duplicate of B added no row.
    expect(
      await prisma.processedMessage.count({
        where: { consumer: 'sales-inventory-events' },
      }),
    ).toBe(3);
  });
});
