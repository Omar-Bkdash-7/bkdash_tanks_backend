import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  AUTH_USER_STATUS_CHANGED_EVENT,
  makeEventEnvelope,
} from '@bkdash/contracts';
import { createLogger } from '@bkdash/common';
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
import { randomUUID } from 'node:crypto';

import { PrismaModule as AuthPrismaModule } from '../../auth/src/prisma/prisma.module.js';
import { PrismaService as AuthPrisma } from '../../auth/src/prisma/prisma.service.js';
import { RegisterRpcHandlers } from '../../auth/src/rpc/register-rpc.handlers.js';
import { PrismaModule as NotificationPrismaModule } from '../../notification/src/prisma/prisma.module.js';
import { PrismaService as NotificationPrisma } from '../../notification/src/prisma/prisma.service.js';
import { NotificationService } from '../../notification/src/notification.service.js';
import { Mailer } from '../../notification/src/mail/mailer.js';
import { renderNotification } from '../../notification/src/mail/templates.js';
import { SalesEventsConsumer } from '../../notification/src/events/sales-events.consumer.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { CustomerService } from '../src/customers/customer.service.js';
import { AuthEventsConsumer } from '../src/consumers/auth-events.consumer.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');
const STAFF = { userId: '0190f0aa-0000-7000-8000-0000000000ee' };
const EMAIL = 'customer@example.com';
const PHONE = '+963944123456';
const FULL_NAME = 'Self Registered';

/**
 * M4.3 verification (docs/tasks/m4.md) across auth, sales and notification:
 *
 * 1. `auth.register` publishes `auth.user.registered.v1`; sales creates a
 *    PENDING_APPROVAL customer linked by `userId`;
 * 2. suspending the account does not touch a registration waiting for staff;
 * 3. staff approval sets the type, flips ACTIVE and the approval email lands
 *    in Mailpit (`sales.customer.approved.v1` → notification);
 * 4. SUSPENDED blocks the active customer and ACTIVE unblocks it;
 * 5. a merge moves the `userId` to the target and leaves exactly one active
 *    record linked to the account.
 */
describe('sales customer accounts (cross-service)', () => {
  let authDb: StartedPostgres;
  let salesDb: StartedPostgres;
  let notificationDb: StartedPostgres;
  let rabbit: StartedRabbitMq;
  let mailpit: StartedMailpit;
  let authPrisma: AuthPrisma;
  let salesPrisma: PrismaService;
  let notificationPrisma: NotificationPrisma;
  let authApp: INestApplication;
  let salesApp: INestApplication;
  let notificationApp: INestApplication;
  let connection: ChannelModel;
  let channel: Channel;
  let confirmChannel: ConfirmChannel;
  let publisher: EventPublisher;
  let workers: OutboxWorker[] = [];
  let consumers: Array<{ stop(tag: string): Promise<void> }> = [];
  let consumerTags: string[] = [];
  let customers: CustomerService;
  let userId: string;
  let customerId: string;

  function migrate(app: 'auth' | 'sales' | 'notification', url: string): void {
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

  async function mailpitMessages(): Promise<{
    total: number;
    messages: MailpitSummary[];
  }> {
    const response = await fetch(`${mailpit.apiUrl}/api/v1/messages`);
    return (await response.json()) as {
      total: number;
      messages: MailpitSummary[];
    };
  }

  async function mailpitText(id: string): Promise<string> {
    const response = await fetch(`${mailpit.apiUrl}/api/v1/message/${id}`);
    const detail = (await response.json()) as { Text: string };
    return detail.Text;
  }

  const customerRow = () =>
    salesPrisma.customer.findUniqueOrThrow({ where: { id: customerId } });

  beforeAll(async () => {
    authDb = await startPostgres();
    salesDb = await startPostgres();
    notificationDb = await startPostgres();
    rabbit = await startRabbitMq();
    mailpit = await startMailpit();
    migrate('auth', authDb.url);
    migrate('sales', salesDb.url);
    migrate('notification', notificationDb.url);

    const authModule = await Test.createTestingModule({
      imports: [AuthPrismaModule.forRoot({ url: authDb.url })],
    }).compile();
    authApp = authModule.createNestApplication();
    await authApp.init();
    authPrisma = authModule.get(AuthPrisma);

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
          consumer: 'sales',
          producer: 'auth',
          patterns: [...AuthEventsConsumer.patterns],
        },
        {
          consumer: 'notification',
          producer: 'sales',
          patterns: [...SalesEventsConsumer.patterns],
        },
      ],
      retryDelaysMs: [100, 200, 300],
    });

    publisher = new EventPublisher({ channel: confirmChannel });
    for (const client of [authPrisma, salesPrisma]) {
      const worker = new OutboxWorker({
        client,
        publisher,
        pollIntervalMs: 50,
        backoffDelaysMs: [100, 200, 300],
      });
      worker.start();
      workers.push(worker);
    }

    const authEvents = new AuthEventsConsumer(confirmChannel, {
      client: salesPrisma,
    });
    const salesEvents = new SalesEventsConsumer(confirmChannel, notifications, {
      // This file sends no order; the staff alert has its own cross-service
      // test (M4.4).
      emails: async () => [],
      users: async () => [],
    });
    consumers = [authEvents, salesEvents];
    consumerTags = [await authEvents.start(), await salesEvents.start()];

    const outbox = new OutboxService();
    customers = new CustomerService({ prisma: salesPrisma, outbox });
  }, 180_000);

  afterAll(async () => {
    for (const worker of workers) {
      await worker.stop().catch(() => undefined);
    }
    for (const [index, consumer] of consumers.entries()) {
      const tag = consumerTags[index];
      if (tag) await consumer.stop(tag).catch(() => undefined);
    }
    // The M3.5 cross-service lesson: let the consumers settle before closing
    // the channel.
    await new Promise((resolve) => setTimeout(resolve, 500));
    await channel?.close().catch(() => undefined);
    await confirmChannel?.close().catch(() => undefined);
    await connection?.close().catch(() => undefined);
    await salesApp?.close();
    await notificationApp?.close();
    await authApp?.close();
    await mailpit?.stop();
    await rabbit?.stop();
    await notificationDb?.stop();
    await salesDb?.stop();
    await authDb?.stop();
  }, 120_000);

  it('creates a PENDING_APPROVAL customer for a registered account', async () => {
    const registered = await new RegisterRpcHandlers({
      prisma: authPrisma,
      outbox: new OutboxService(),
    }).handleRegister({
      email: EMAIL,
      phone: PHONE,
      fullName: FULL_NAME,
      locale: 'ar',
    });
    if (!registered.ok) throw new Error(`register failed: ${registered.reason}`);
    userId = registered.userId;

    const customer = await waitFor(
      () => salesPrisma.customer.findUnique({ where: { userId } }),
      (row) => row !== null,
      'sales to create the customer',
    );
    expect(customer).toMatchObject({
      type: 'RETAIL',
      status: 'PENDING_APPROVAL',
      name: FULL_NAME,
      email: EMAIL,
      phone: PHONE,
    });
    expect(customer?.code).toMatch(/^WEB-[0-9A-F]{12}$/);
    customerId = customer!.id;
  });

  it('leaves a customer waiting for approval alone when the account changes', async () => {
    await publisher.publish(
      makeEventEnvelope({
        type: AUTH_USER_STATUS_CHANGED_EVENT,
        version: 1,
        producer: 'auth',
        occurredAt: new Date().toISOString(),
        correlationId: randomUUID(),
        actor: { userId: STAFF.userId },
        data: { userId, from: 'PENDING', to: 'SUSPENDED' },
      }),
    );
    // Give the consumer a moment, then assert nothing moved.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect((await customerRow()).status).toBe('PENDING_APPROVAL');
  });

  it('approves the customer and sends the approval email', async () => {
    const approved = await customers.approve({
      actor: STAFF,
      customerId,
      type: 'WHOLESALE',
      locale: 'en',
    });
    if (!approved.ok) throw new Error(`approve failed: ${approved.reason}`);
    expect(approved.customer.status).toBe('ACTIVE');
    expect(approved.customer.type).toBe('WHOLESALE');

    const expected = renderNotification('CUSTOMER_APPROVED', 'en', {});
    const delivered = await waitFor(
      () => mailpitMessages(),
      (value) => value.messages.some((message) => message.To[0]?.Address === EMAIL),
      'the approval email in Mailpit',
    );
    const message = delivered.messages.find(
      (row) => row.To[0]?.Address === EMAIL,
    )!;
    expect(message.Subject).toBe(expected.subject);
    expect(await mailpitText(message.ID)).toContain('place orders');

    // One notification row, written before SMTP (11-notification.md).
    const rows = await notificationPrisma.notification.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      template: 'CUSTOMER_APPROVED',
      toAddress: EMAIL,
      status: 'SENT',
    });

    // Re-approving publishes no second email.
    const again = await customers.approve({
      actor: STAFF,
      customerId,
      type: 'WHOLESALE',
      locale: 'en',
    });
    expect(again.ok).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect((await mailpitMessages()).total).toBe(1);
  });

  it('blocks on suspension and unblocks on activation', async () => {
    const publish = (from: string, to: string) =>
      publisher.publish(
        makeEventEnvelope({
          type: AUTH_USER_STATUS_CHANGED_EVENT,
          version: 1,
          producer: 'auth',
          occurredAt: new Date().toISOString(),
          correlationId: randomUUID(),
          actor: { userId: STAFF.userId },
          data: { userId, from, to },
        }),
      );

    await publish('ACTIVE', 'SUSPENDED');
    expect(
      (await waitFor(
        () => customerRow(),
        (row) => row.status === 'BLOCKED',
        'the customer to be blocked',
      )).status,
    ).toBe('BLOCKED');

    await publish('SUSPENDED', 'ACTIVE');
    expect(
      (await waitFor(
        () => customerRow(),
        (row) => row.status === 'ACTIVE',
        'the customer to be unblocked',
      )).status,
    ).toBe('ACTIVE');
  });

  it('merges the account into an existing customer and keeps one linked record', async () => {
    const target = await customers.create({
      actor: STAFF,
      code: 'C-MERGE-1',
      type: 'WHOLESALE',
      name: 'Existing wholesale customer',
    });
    if (!target.ok) throw new Error('target create failed');

    const merged = await customers.merge({
      actor: STAFF,
      customerId,
      intoCustomerId: target.customer.customerId,
    });
    if (!merged.ok) throw new Error(`merge failed: ${merged.reason}`);

    expect(merged.customer.customerId).toBe(target.customer.customerId);
    expect(merged.customer.userId).toBe(userId);
    expect(merged.merged.customerId).toBe(customerId);
    expect(merged.merged.status).toBe('MERGED');
    expect(merged.merged.mergedIntoId).toBe(target.customer.customerId);
    expect(merged.merged.userId).toBeNull();

    const linked = await salesPrisma.customer.findMany({ where: { userId } });
    expect(linked).toHaveLength(1);
    expect(linked[0].id).toBe(target.customer.customerId);

    // The tombstone is refused for approval and cannot be merged twice.
    const again = await customers.approve({
      actor: STAFF,
      customerId,
      type: 'WHOLESALE',
      locale: 'en',
    });
    expect(again).toEqual({ ok: false, reason: 'merged_customer' });
  });
});
