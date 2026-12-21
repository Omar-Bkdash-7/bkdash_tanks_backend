import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SALES_ORDER_CONFIRMED_EVENT } from '@bkdash/contracts';
import { createLogger } from '@bkdash/common';
import { configureMoney } from '@bkdash/money';
import { EventPublisher, setupTopology } from '@bkdash/messaging';
import { OutboxService, OutboxWorker } from '@bkdash/outbox';
import {
  startMailpit,
  startPostgres,
  startRabbitMq,
  type StartedMailpit,
  type StartedPostgres,
  type StartedRabbitMq,
} from '@bkdash/testing';
import * as amqp from 'amqplib';
import type { Channel, ChannelModel, ConfirmChannel } from 'amqplib';

import { PrismaModule as NotificationPrismaModule } from '../../notification/src/prisma/prisma.module.js';
import { PrismaService as NotificationPrisma } from '../../notification/src/prisma/prisma.service.js';
import { NotificationService } from '../../notification/src/notification.service.js';
import { Mailer } from '../../notification/src/mail/mailer.js';
import { SalesEventsConsumer } from '../../notification/src/events/sales-events.consumer.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { OrderService } from '../src/orders/order.service.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');
const STAFF = { userId: '0190f0aa-0000-7000-8000-0000000000ee' };
const STAFF_EMAIL = 'ops@bkdash.test';
const CUSTOMER_EMAIL = 'customer@example.com';
const ITEM_ID = '0190f0aa-0000-7000-8000-0000000a0001';

configureMoney({
  base: { code: 'SYP', decimals: 0 },
  secondary: { code: 'USD', decimals: 2 },
});

/**
 * M4.4 verification (docs/tasks/m4.md) across sales and notification: a
 * customer-app order ends REQUESTED, sales publishes
 * `sales.order.requested.v1` through the outbox, notification resolves the
 * staff recipients (stubbed here — auth's `users.by-permission` has its own
 * suite) and Mailpit receives the alert; staff confirmation then publishes
 * `sales.order.confirmed.v1`.
 */
describe('order request alert (cross-service)', () => {
  let salesDb: StartedPostgres;
  let notificationDb: StartedPostgres;
  let rabbit: StartedRabbitMq;
  let mailpit: StartedMailpit;
  let salesPrisma: PrismaService;
  let notificationPrisma: NotificationPrisma;
  let salesApp: INestApplication;
  let notificationApp: INestApplication;
  let connection: ChannelModel;
  let channel: Channel;
  let confirmChannel: ConfirmChannel;
  let worker: OutboxWorker;
  let consumer: SalesEventsConsumer;
  let consumerTag: string;
  let orders: OrderService;
  let customerId: string;

  function migrate(app: 'sales' | 'notification', url: string): void {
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

  interface MailpitSummary {
    ID: string;
    Subject: string;
    To: Array<{ Address: string }>;
  }

  const messages = async (): Promise<MailpitSummary[]> => {
    const response = await fetch(`${mailpit.apiUrl}/api/v1/messages`);
    const body = (await response.json()) as { messages: MailpitSummary[] };
    return body.messages;
  };

  beforeAll(async () => {
    salesDb = await startPostgres();
    notificationDb = await startPostgres();
    rabbit = await startRabbitMq();
    mailpit = await startMailpit();
    migrate('sales', salesDb.url);
    migrate('notification', notificationDb.url);

    const salesModule = await Test.createTestingModule({
      imports: [PrismaModule.forRoot({ url: salesDb.url })],
    }).compile();
    salesApp = salesModule.createNestApplication();
    await salesApp.init();
    salesPrisma = salesModule.get(PrismaService);

    const notificationModule = await Test.createTestingModule({
      imports: [NotificationPrismaModule.forRoot({ url: notificationDb.url })],
    }).compile();
    notificationApp = notificationModule.createNestApplication();
    await notificationApp.init();
    notificationPrisma = notificationModule.get(NotificationPrisma);

    const notifications = new NotificationService(
      notificationPrisma,
      new Mailer({
        host: mailpit.host,
        port: mailpit.smtpPort,
        from: 'no-reply@bkdash.local',
      }),
      createLogger({ level: 'silent' }),
    );

    connection = await amqp.connect(rabbit.url);
    channel = await connection.createChannel();
    confirmChannel = await connection.createConfirmChannel();
    await setupTopology(confirmChannel, {
      bindings: [
        {
          consumer: 'notification',
          producer: 'sales',
          patterns: [...SalesEventsConsumer.patterns],
        },
        // `sales.order.confirmed` has no consumer until inventory reserves
        // stock (M4.5); without a binding the outbox's mandatory publish
        // would be NO_ROUTE. The placeholder queue is this test's alone.
        {
          consumer: 'inventory',
          producer: 'sales',
          patterns: [SALES_ORDER_CONFIRMED_EVENT],
        },
      ],
      retryDelaysMs: [100, 200, 300],
    });

    const publisher = new EventPublisher({ channel: confirmChannel });
    worker = new OutboxWorker({
      client: salesPrisma,
      publisher,
      pollIntervalMs: 50,
      backoffDelaysMs: [100, 200, 300],
    });
    worker.start();

    consumer = new SalesEventsConsumer(confirmChannel, notifications, {
      emails: async (permission) =>
        permission === 'sales:write' ? [STAFF_EMAIL] : [],
      users: async (permission) =>
        permission === 'sales:write'
          ? [{ userId: STAFF.userId, email: STAFF_EMAIL, locale: 'en' }]
          : [],
    });
    consumerTag = await consumer.start();

    const priceList = await salesPrisma.priceList.create({
      data: { code: 'RETAIL', name: 'Retail', isDefault: true },
    });
    await salesPrisma.priceListItem.create({
      data: {
        priceListId: priceList.id,
        itemId: ITEM_ID,
        itemSku: 'A-100',
        itemName: 'Water 0.5L',
        currency: 'USD',
        minQty: '1',
        unitPrice: '10.50',
      },
    });
    const customer = await salesPrisma.customer.create({
      data: {
        code: 'C-0100',
        type: 'RETAIL',
        name: 'Al Noor Trading',
        email: CUSTOMER_EMAIL,
        status: 'ACTIVE',
        priceListId: priceList.id,
      },
    });
    customerId = customer.id;

    orders = new OrderService({
      prisma: salesPrisma,
      outbox: new OutboxService(),
      timeZone: 'Asia/Damascus',
      items: {
        resolve: async (itemId) =>
          itemId === ITEM_ID
            ? {
                ok: true,
                item: {
                  itemId,
                  sku: 'A-100',
                  name: 'Water 0.5L',
                  unitCode: 'CARTON',
                },
              }
            : { ok: false, reason: 'not_found' },
      },
    });
  }, 180_000);

  afterAll(async () => {
    await worker?.stop().catch(() => undefined);
    if (consumerTag) await consumer?.stop(consumerTag).catch(() => undefined);
    // The M3.5 cross-service lesson: let the consumers settle first.
    await new Promise((resolve) => setTimeout(resolve, 500));
    await channel?.close().catch(() => undefined);
    await confirmChannel?.close().catch(() => undefined);
    await connection?.close().catch(() => undefined);
    await salesApp?.close();
    await notificationApp?.close();
    await salesDb?.stop();
    await notificationDb?.stop();
  });

  it('alerts the staff about a customer order, then publishes the confirmation', async () => {
    const created = await orders.create({
      actor: STAFF,
      source: 'CUSTOMER_APP',
      customerId,
      currency: 'USD',
      fxRate: '15000',
      orderDate: '2026-03-02',
      deliveryMethod: 'PICKUP',
      lines: [{ itemId: ITEM_ID, quantity: '4' }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.order.status).toBe('REQUESTED');
    expect(Number(created.order.total)).toBe(42);

    const inbox = await waitFor(
      messages,
      (list) =>
        list.some(
          (message) =>
            message.Subject === 'New customer order in bkdash' &&
            message.To.some((to) => to.Address === STAFF_EMAIL),
        ),
      'the staff alert',
    );
    const alert = inbox.find(
      (message) => message.Subject === 'New customer order in bkdash',
    );
    expect(alert).toBeDefined();

    const detail = (await (
      await fetch(`${mailpit.apiUrl}/api/v1/message/${alert?.ID}`)
    ).json()) as { Text: string };
    expect(detail.Text).toContain('Al Noor Trading');
    expect(detail.Text).toContain(created.order.orderNo);
    // The event carries the amount as stored (dec(18,2)); the template prints
    // it with the currency code.
    expect(detail.Text).toContain('Total: 42 USD');

    const ledger = await notificationPrisma.notification.findMany({
      where: { toAddress: STAFF_EMAIL },
    });
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      template: 'ORDER_REQUESTED',
      status: 'SENT',
      channel: 'EMAIL',
    });

    const confirmed = await orders.confirm({
      actor: STAFF,
      orderId: created.order.orderId,
    });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    expect(confirmed.order.status).toBe('CONFIRMED');

    const published = await waitFor(
      () =>
        salesPrisma.outboxEvent.findMany({
          where: { aggregateId: created.order.orderId },
          orderBy: { occurredAt: 'asc' },
        }),
      (list) =>
        list.length === 2 && list.every((event) => event.publishedAt !== null),
      'the requested and confirmed events to be published',
    );
    expect(published.map((event) => event.type)).toEqual([
      'sales.order.requested.v1',
      'sales.order.confirmed.v1',
    ]);
    expect(published[1]?.payload).toMatchObject({
      orderId: created.order.orderId,
      customerId,
      lines: [{ itemId: ITEM_ID, quantity: '4' }],
    });
    // The confirmation is staff-facing here; no customer email is sent in
    // M4.4 (the customer's confirmation belongs with the invoice, M4.6).
    expect(
      await notificationPrisma.notification.count({
        where: { toAddress: CUSTOMER_EMAIL },
      }),
    ).toBe(0);
  }, 60_000);
});
