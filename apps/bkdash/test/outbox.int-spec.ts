import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as amqp from 'amqplib';
import type { Channel, ChannelModel, ConfirmChannel } from 'amqplib';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { makeEventEnvelope, newEventId, type EventEnvelope } from '@bkdash/contracts';
import { EventPublisher, setupTopology, type TopologyBinding } from '@bkdash/messaging';
import {
  IdempotentConsumer,
  OUTBOX_NOTIFY_CHANNEL,
  OutboxService,
  OutboxWorker,
  PostgresOutboxWakeup,
  type IdempotentConsumerOptions,
  type OutboxPublisher,
  type OutboxScope,
  type RawSqlClient,
} from '@bkdash/outbox';
import {
  startPostgres,
  startRabbitMq,
  type StartedPostgres,
  type StartedRabbitMq,
} from '@bkdash/testing';

// Relative imports on purpose: the integration test exercises the app's OWN
// PrismaService and its migrations (the pattern of record, ADR-002).
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

/**
 * M0.8 verification (docs/tasks/m0.md) against real Postgres + RabbitMQ:
 *
 * 1. rows committed while the worker was stopped are published — nothing is
 *    lost between "after commit and before publish";
 * 2. two competing workers never publish the same row at once (`FOR UPDATE
 *    SKIP LOCKED`): 24 rows become exactly 24 distinct deliveries;
 * 3. a failed publish records attempts + backoff in the same transaction and
 *    the row is published once the backoff clears;
 * 4. `IdempotentConsumer` applies a delivered event exactly once — duplicate
 *    deliveries are skipped, and a failing effect retries to a clean first
 *    application (dedupe row and effect in the same transaction);
 * 5. a committed row wakes an idle worker immediately through Postgres
 *    LISTEN/NOTIFY, even when the safety poll interval is 30 s.
 */
describe('transactional outbox + idempotent consumer (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let postgres: StartedPostgres;
  let rabbit: StartedRabbitMq;
  let connection: ChannelModel;
  let channel: Channel; // topology + queue inspection + stop publishing?
  let confirmChannel: ConfirmChannel; // the workers'/publisher's channel

  beforeAll(async () => {
    postgres = await startPostgres();

    // The repository's own deploy path — same command CI and containers run.
    const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');
    const deployed = spawnSync(
      process.execPath,
      ['scripts/prisma-loop.mjs', 'migrate-deploy', 'bkdash'],
      {
        cwd: repoRoot,
        env: { ...process.env, BKDASH_DATABASE_URL: postgres.url },
        encoding: 'utf8',
      },
    );
    if (deployed.status !== 0) {
      throw new Error(
        `prisma migrate deploy failed:\n${deployed.stdout}\n${deployed.stderr}`,
      );
    }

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
  }, 120_000);

  const outbox = new OutboxService();

  /** The worker's publisher: confirm channel, exactly as production wiring. */
  function confirmedPublisher(): EventPublisher {
    return new EventPublisher({ channel: confirmChannel });
  }

  async function seedEvent(
    envelope: EventEnvelope,
    scope: OutboxScope,
  ): Promise<void> {
    // A service's business transaction commits state and the outbox row
    // atomically — mirrored here over the app's own Prisma client.
    await prisma.$transaction(async (tx) => {
      await outbox.add(tx, envelope, scope);
    });
  }

  async function rowState(
    eventId: string,
  ): Promise<{ published_at: string | null; attempts: number; last_error: string | null }> {
    const rows = (await prisma.$queryRawUnsafe(
      `SELECT published_at, attempts, last_error
       FROM outbox_events WHERE id = $1::uuid`,
      eventId,
    )) as unknown as Array<{
      published_at: Date | string | null;
      attempts: number;
      last_error: string | null;
    }>;
    expect(rows).toHaveLength(1);
    const row = rows[0];
    return {
      published_at:
        row.published_at == null ? null : new Date(row.published_at).toISOString(),
      attempts: Number(row.attempts),
      last_error: row.last_error,
    };
  }

  async function countRows(query: string, ...values: unknown[]): Promise<number> {
    const rows = (await prisma.$queryRawUnsafe(
      query,
      ...values,
    )) as unknown as Array<{ n: number }>;
    return Number(rows[0]['n']);
  }

  /** Polls `predicate` until true; fails with `label` on timeout. */
  async function waitFor(
    label: string,
    predicate: () => Promise<boolean>,
    timeoutMs = 10_000,
  ): Promise<void> {
    const start = Date.now();
    for (;;) {
      if (await predicate()) return;
      if (Date.now() - start > timeoutMs) {
        throw new Error(`waitFor timed out: ${label}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  /** Reads all messages out of a queue (noAck) — leaves the queue empty. */
  async function drainQueue(
    queue: string,
  ): Promise<Array<{ id: string; properties: Record<string, unknown>; body: unknown }>> {
    const drained: Array<{
      id: string;
      properties: Record<string, unknown>;
      body: unknown;
    }> = [];
    for (;;) {
      const message = await channel.get(queue, { noAck: true });
      if (message === false) return drained;
      const properties = message.properties as unknown as Record<string, unknown>;
      drained.push({
        id: String(properties['messageId']),
        properties,
        body: JSON.parse(String(message.content)),
      });
    }
  }

  async function publishedCount(type: string): Promise<number> {
    return countRows(
      `SELECT COUNT(*)::int AS n FROM outbox_events
       WHERE type = $1 AND published_at IS NOT NULL`,
      type,
    );
  }

  it('publishes rows committed while the worker was stopped', async () => {
    const bindings: TopologyBinding[] = [
      { consumer: 'c1', producer: 't1', patterns: ['t1.invoice.confirmed.v1'] },
    ];
    await setupTopology(channel, {
      bindings,
      retryDelaysMs: [100, 200, 300],
    });

    const event = makeEventEnvelope({
      type: 't1.invoice.confirmed.v1',
      version: 1,
      producer: 't1',
      occurredAt: new Date().toISOString(),
      correlationId: 'corr-restart',
      actor: { role: 'accountant' },
      data: { invoiceId: 'inv-1', totalValueBase: '7500000' },
    });
    await seedEvent(event, { aggregateType: 'Invoice', aggregateId: event.id });

    // "After commit and before publish": the row waits unpublished.
    expect((await rowState(event.id)).published_at).toBeNull();

    const worker = new OutboxWorker({
      client: prisma,
      publisher: confirmedPublisher(),
      pollIntervalMs: 20,
      backoffDelaysMs: [100, 200, 300],
    });
    worker.start();
    try {
      await waitFor('row published', async () =>
        (await publishedCount('t1.invoice.confirmed.v1')) === 1,
      );

      // The event reached the consumer queue exactly as committed.
      const messages = await drainQueue('c1.t1');
      expect(messages).toHaveLength(1);
      const [message] = messages;
      expect(message.body).toEqual(event);
      // The M0.7.1 publisher's published attributes round-trip.
      expect(message.properties['deliveryMode']).toBe(2);
      expect(message.properties['contentType']).toBe('application/json');
      expect(message.properties['messageId']).toBe(event.id);
      expect(message.properties['correlationId']).toBe('corr-restart');
    } finally {
      await worker.stop();
    }
  });

  it('two workers never publish the same row at once', async () => {
    const bindings: TopologyBinding[] = [
      { consumer: 'c2', producer: 't2', patterns: ['t2.document.created.v1'] },
    ];
    await setupTopology(channel, { bindings, retryDelaysMs: [100, 200, 300] });

    const ids: string[] = [];
    for (let i = 0; i < 24; i++) {
      const event = makeEventEnvelope({
        type: 't2.document.created.v1',
        version: 1,
        producer: 't2',
        occurredAt: new Date().toISOString(),
        correlationId: `corr-t2-${i}`,
        actor: {},
        data: { seq: i },
      });
      ids.push(event.id);
      await seedEvent(event, { aggregateType: 'Document', aggregateId: event.id });
    }

    // Two competing workers over their own confirm channels.
    const workerA = new OutboxWorker({
      client: prisma,
      publisher: confirmedPublisher(),
      batchSize: 5,
      pollIntervalMs: 20,
      backoffDelaysMs: [100, 200, 300],
    });
    const workerB = new OutboxWorker({
      client: prisma,
      publisher: confirmedPublisher(),
      batchSize: 5,
      pollIntervalMs: 20,
      backoffDelaysMs: [100, 200, 300],
    });
    workerA.start();
    workerB.start();
    try {
      await waitFor('all rows published', async () =>
        (await publishedCount('t2.document.created.v1')) === 24,
      );

      // Drain the notifications queue: every event exactly once — workers
      // never shared a row (SKIP LOCKED), confirms covered every publish.
      const messages = await drainQueue('c2.t2');
      expect(messages).toHaveLength(24);
      expect(new Set(messages.map((message) => message.id)).size).toBe(24);
      expect(messages.map((message) => message.id).sort()).toEqual(
        [...ids].sort(),
      );
    } finally {
      await workerA.stop();
      await workerB.stop();
    }
  });

  it('a failing publish backs off, records the error and is published later', async () => {
    const event = makeEventEnvelope({
      type: 't3.retry.test.v1',
      version: 1,
      producer: 't3',
      occurredAt: new Date().toISOString(),
      correlationId: 'corr-backoff',
      actor: {},
      data: { attempt: 0 },
    });
    await seedEvent(event, { aggregateType: 'Retry', aggregateId: event.id });

    // A flaky publisher double: fails twice, then succeeds. Deterministic
    // failure semantics without any broker involvement.
    const attemptsMade: EventEnvelope[] = [];
    const publisher: OutboxPublisher = {
      publish: async (candidate) => {
        attemptsMade.push(candidate);
        if (attemptsMade.length <= 2) {
          throw new Error(`boom #${attemptsMade.length}`);
        }
      },
    };
    const worker = new OutboxWorker({
      client: prisma,
      publisher,
      pollIntervalMs: 20,
      backoffDelaysMs: [100, 200, 5_000],
    });

    // 1st drain → failure: attempts = 1, error recorded, retry due in ~100 ms.
    await worker.drainOnce();
    let state = await rowState(event.id);
    expect(state.published_at).toBeNull();
    expect(state.attempts).toBe(1);
    expect(state.last_error).toBe('boom #1');

    // Still inside the backoff window → the next poll publishes nothing.
    expect(await worker.drainOnce()).toBe(0);

    // After the first backoff step, the retry fails again (ladder step 2).
    await new Promise((resolve) => setTimeout(resolve, 150));
    await worker.drainOnce();
    state = await rowState(event.id);
    expect(state.attempts).toBe(2);
    expect(state.last_error).toBe('boom #2');

    // Third attempt (after the second step): published, bookkeeping cleared.
    await new Promise((resolve) => setTimeout(resolve, 250));
    await worker.drainOnce();
    state = await rowState(event.id);
    expect(state.published_at).not.toBeNull();
    expect(state.attempts).toBe(2); // attempts counts FAILURES, not successes
    expect(state.last_error).toBeNull();
    expect(attemptsMade).toHaveLength(3);
    expect(attemptsMade.every((candidate) => candidate.id === event.id)).toBe(true);
  });

  it('a committed row wakes an idle worker through LISTEN/NOTIFY before the safety poll', async () => {
    const bindings: TopologyBinding[] = [
      { consumer: 'c5', producer: 't5', patterns: ['t5.order.created.v1'] },
    ];
    await setupTopology(channel, { bindings, retryDelaysMs: [100, 200, 300] });

    const wakeup = new PostgresOutboxWakeup({ url: postgres.url });
    const worker = new OutboxWorker({
      client: prisma,
      publisher: confirmedPublisher(),
      wakeup,
      pollIntervalMs: 30_000,
      maxPollIntervalMs: 30_000,
      backoffDelaysMs: [100, 200, 300],
    });
    worker.start();
    try {
      // Wait until the dedicated LISTEN session is registered (an initial
      // catch-up wake already ran at that point).
      await waitFor('LISTEN listener active', async () =>
        (await countRows(
          `SELECT COUNT(*)::int AS n FROM pg_stat_activity
           WHERE query = $1 AND state = 'idle'`,
          `LISTEN ${OUTBOX_NOTIFY_CHANNEL}`,
        )) >= 1,
      );
      const event = makeEventEnvelope({
        type: 't5.order.created.v1',
        version: 1,
        producer: 't5',
        occurredAt: new Date().toISOString(),
        correlationId: 'corr-notify',
        actor: { role: 'clerk' },
        data: { orderId: 'ord-notify' },
      });
      await seedEvent(event, { aggregateType: 'Order', aggregateId: event.id });

      // The safety poll is 30 s away; only NOTIFY delivers the row promptly.
      await waitFor(
        'row published by wakeup',
        async () =>
          (await publishedCount('t5.order.created.v1')) === 1,
        5_000,
      );
      const messages = await drainQueue('c5.t5');
      expect(messages).toHaveLength(1);
      expect(messages[0].id).toBe(event.id);
    } finally {
      await worker.stop();
    }
  });

  it('the idempotent consumer applies a delivered event exactly once', async () => {
    const bindings: TopologyBinding[] = [
      { consumer: 'c4', producer: 't4', patterns: ['t4.order.status-changed.v1'] },
    ];
    await setupTopology(channel, {
      bindings,
      retryDelaysMs: [100, 200, 300],
    });

    // Observability for the idempotency guarantees:
    const appliedIds: string[] = []; // successful effects
    let handledCount = 0n; // deliveries that reached handleEnvelope
    let failFirstApply = false;

    class AuditConsumer extends IdempotentConsumer {
      constructor(
        consumerChannel: ConfirmChannel,
        options: IdempotentConsumerOptions,
      ) {
        super(consumerChannel, 'c4.t4', 'c4.t4.dlq', options);
      }

      protected async handleEnvelope(envelope: EventEnvelope): Promise<void> {
        handledCount += 1n;
        await super.handleEnvelope(envelope);
      }

      protected async apply(
        tx: RawSqlClient,
        envelope: EventEnvelope,
      ): Promise<void> {
        if (failFirstApply) {
          failFirstApply = false;
          throw new Error('effect fails on the first application');
        }
        // The effect inside the dedupe transaction: one audit row per event.
        // audit_trail.id's Prisma default does not exist at SQL level, so this
        // raw INSERT mints its own v7 id.
        await tx.$executeRawUnsafe(
          `INSERT INTO audit_trail (id, entity_type, entity_id, action, changes)
           VALUES ($1::uuid, $2::varchar, $3::uuid, $4, $5::jsonb)`,
          newEventId(),
          'Order',
          envelope.id,
          'UPDATE',
          JSON.stringify({ correlationId: envelope.correlationId }),
        );
        appliedIds.push(envelope.id);
      }
    }

    const consumer = new AuditConsumer(confirmChannel, {
      consumerName: 'inventory-stock',
      client: prisma,
      retryDelaysMs: [100, 200, 300],
    });
    const consumerTag = await consumer.start();

    const event = makeEventEnvelope({
      type: 't4.order.status-changed.v1',
      version: 1,
      producer: 't4',
      occurredAt: new Date().toISOString(),
      correlationId: 'corr-idem',
      actor: { role: 'clerk' },
      data: { orderId: 'ord-1', from: 'DRAFT', to: 'CONFIRMING' },
    });
    await seedEvent(event, { aggregateType: 'Order', aggregateId: event.id });

    const worker = new OutboxWorker({
      client: prisma,
      publisher: confirmedPublisher(),
      pollIntervalMs: 20,
      backoffDelaysMs: [100, 200, 300],
    });
    worker.start();
    try {
      // a) outbox → worker → consumer: processed and applied exactly once.
      await waitFor('processed_messages row', async () =>
        (await countRows(
          `SELECT COUNT(*)::int AS n FROM processed_messages
           WHERE consumer = $1 AND message_id = $2::uuid`,
          'inventory-stock',
          event.id,
        )) === 1,
      );
      await waitFor('audit effect applied', async () =>
        (await auditCount(event.id)) === 1,
      );
      expect(appliedIds).toEqual([event.id]);

      // b) a duplicate delivery: skipped, no second effect, no DLQ visit.
      await channel.sendToQueue('c4.t4', Buffer.from(JSON.stringify(event)), {
        persistent: true,
      });
      await waitFor('duplicate delivered and skipped', async () =>
        handledCount === 2n,
      );
      expect(appliedIds).toEqual([event.id]); // NOT applied twice
      expect((await auditCount(event.id))).toBe(1);
      await expect(drainQueue('c4.t4.dlq')).resolves.toHaveLength(0);

      // c) a failing effect rolls back the dedupe row and retries — the
      //    delay-queued redelivery is a clean first application.
      failFirstApply = true;
      const retryEvent = makeEventEnvelope({
        type: 't4.order.status-changed.v1',
        version: 1,
        producer: 't4',
        occurredAt: new Date().toISOString(),
        correlationId: 'corr-idem-retry',
        actor: {},
        data: { orderId: 'ord-2', from: 'CONFIRMING', to: 'CONFIRMED' },
      });
      await channel.sendToQueue(
        'c4.t4',
        Buffer.from(JSON.stringify(retryEvent)),
        { persistent: true },
      );
      await waitFor('retried application succeeded', async () =>
        (await auditCount(retryEvent.id)) === 1 &&
        (await countRows(
          `SELECT COUNT(*)::int AS n FROM processed_messages
           WHERE consumer = $1 AND message_id = $2::uuid`,
          'inventory-stock',
          retryEvent.id,
        )) === 1,
      );
      // Both the failed first attempt and the success reached the consumer.
      expect(handledCount).toBe(4n);
      expect(appliedIds.filter((id) => id === retryEvent.id)).toEqual([
        retryEvent.id,
      ]);
      expect(appliedIds.filter((id) => id === event.id)).toHaveLength(1);
      await expect(drainQueue('c4.t4.dlq')).resolves.toHaveLength(0);
    } finally {
      await consumer.stop(consumerTag);
      await worker.stop();
    }
  });

  /** Audit rows written by the test's effect, per event id (uuid-unique). */
  async function auditCount(entityId: string): Promise<number> {
    return countRows(
      `SELECT COUNT(*)::int AS n FROM audit_trail WHERE entity_id = $1::uuid`,
      entityId,
    );
  }

  afterAll(async () => {
    await confirmChannel?.close().catch(() => undefined);
    await channel?.close().catch(() => undefined);
    await connection?.close().catch(() => undefined);
    await rabbit?.stop();
    await app?.close();
    await postgres?.stop();
  });
});
