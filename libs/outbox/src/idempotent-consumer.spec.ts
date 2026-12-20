import type { ConfirmChannel, ConsumeMessage } from 'amqplib';
import { describe, expect, it, vi } from 'vitest';
import { makeEventEnvelope, type EventEnvelope } from '@bkdash/contracts';
import type { RawSqlClient, RawSqlTransactionalClient } from './client.js';
import { IdempotentConsumer, type IdempotentConsumerOptions } from './idempotent-consumer.js';

function envelope(): EventEnvelope {
  return makeEventEnvelope({
    type: 't.unit.order.status-changed.v1',
    version: 1,
    occurredAt: '2026-11-02T09:00:00.000Z',
    producer: 't.unit',
    correlationId: 'corr-1',
    actor: { role: 'clerk' },
    data: { orderId: 'ord-1' },
  });
}

/** Channel double in the EventConsumer style (consumer.spec.ts). */
function createMockChannel(): ConfirmChannel {
  return {
    prefetch: vi.fn().mockResolvedValue(undefined),
    consume: vi.fn().mockResolvedValue({ consumerTag: 'tag' } as never),
    cancel: vi.fn().mockResolvedValue(undefined),
    ack: vi.fn(),
    nack: vi.fn(),
    sendToQueue: vi.fn(
      (
        _queue: string,
        _content: Buffer,
        _options?: unknown,
        callback?: (error: unknown) => void,
      ) => {
        callback?.(null);
        return true;
      },
    ),
  } as unknown as ConfirmChannel;
}

/** The consume callback EventConsumer.start() registers. */
function consumeCallback(
  channel: ConfirmChannel,
): (message: ConsumeMessage | null) => void {
  const mock = channel.consume as unknown as { mock: { calls: unknown[][] } };
  const each = mock.mock.calls[0] as unknown[];
  return each[1] as (message: ConsumeMessage | null) => void;
}

function createMockMessage(content: string): ConsumeMessage {
  return {
    content: Buffer.from(content, 'utf8'),
    properties: { headers: {} },
    fields: {},
  } as ConsumeMessage;
}

interface TestState {
  /** $executeRawUnsafe return values (shift-driven for the insert-first). */
  txInserted: number[];
  transactions: number;
  applies: { tx: RawSqlClient; envelope: EventEnvelope }[];
  failFirstApply: boolean;
}

function makeClient(state: TestState): { client: RawSqlTransactionalClient; tx: RawSqlClient } {
  const tx: RawSqlClient = {
    $queryRawUnsafe: vi.fn(async () => []),
    $executeRawUnsafe: vi.fn(async (query: string) => {
      if (query.includes('INSERT INTO processed_messages')) {
        // insert-first: the test decides whether the row lands (1) or
        // conflicts (0)
        return state.txInserted.shift() ?? 1;
      }
      return 1;
    }),
  };
  const client: RawSqlTransactionalClient = {
    ...tx,
    // Plain closure (not vi.fn): the generic signature must survive
    async $transaction<R>(fn: (tx: RawSqlClient) => Promise<R>, _options?: unknown): Promise<R> {
      state.transactions += 1;
      return fn(tx);
    },
  };
  return { client, tx };
}

class TestIdempotentConsumer extends IdempotentConsumer {
  constructor(
    channel: ConfirmChannel,
    queue: string,
    dlq: string,
    options: IdempotentConsumerOptions,
    private readonly state: TestState,
  ) {
    super(channel, queue, dlq, options);
  }

  protected async apply(_tx: RawSqlClient, envelope: EventEnvelope): Promise<void> {
    this.state.applies.push({ tx: _tx, envelope });
    if (this.state.failFirstApply) {
      this.state.failFirstApply = false;
      throw new Error('first application fails');
    }
  }
}

describe('IdempotentConsumer', () => {
  function harness() {
    const state: TestState = {
      txInserted: [],
      transactions: 0,
      applies: [],
      failFirstApply: false,
    };
    const { client, tx } = makeClient(state);
    const channel = createMockChannel();
    const consumer = new TestIdempotentConsumer(
      channel,
      'c.unit.t.unit',
      'c.unit.t.unit.dlq',
      {
        consumerName: 'unit-stock',
        client,
        retryDelaysMs: [100, 200, 300],
      },
      state,
    );
    return { consumer, channel, client, state, tx };
  }

  it('insert-first: a fresh message runs the effect in the same transaction', async () => {
    const { consumer, tx, state } = harness();
    state.txInserted.push(1);
    const event = envelope();

    await consumer['handleEnvelope'](event);

    expect(state.transactions).toBe(1);
    expect(state.applies).toEqual([{ tx, envelope: event }]);
    const rawCall = (tx.$executeRawUnsafe as ReturnType<typeof vi.fn>).mock
      .calls[0];
    expect(String(rawCall[0])).toContain('INSERT INTO processed_messages');
    expect(String(rawCall[0])).toContain(
      'ON CONFLICT (consumer, message_id) DO NOTHING',
    );
    expect(rawCall[1]).toBe('unit-stock');
    expect(rawCall[2]).toBe(event.id);
  });

  it('skips a duplicate delivery without applying the effect', async () => {
    const { consumer, state } = harness();
    state.txInserted.push(0); // ON CONFLICT DO NOTHING → no row inserted

    await consumer['handleEnvelope'](envelope());

    expect(state.transactions).toBe(1);
    expect(state.applies).toHaveLength(0);
  });

  it('a failing effect rolls everything back into the retry path', async () => {
    const { consumer, channel, state } = harness();
    state.failFirstApply = true;
    state.txInserted.push(1, 1); // the retry is a clean first application

    await consumer.start(); // registers the real consume callback
    const deliver = consumeCallback(channel);
    const event = envelope();

    // Attempt 1: the tx rolls back (effect throws) → EventConsumer retry path
    deliver(createMockMessage(JSON.stringify(event)));
    await vi.waitFor(() => {
      expect(
        (channel.sendToQueue as ReturnType<typeof vi.fn>).mock.calls,
      ).toHaveLength(1);
    });
    expect(
      (channel.sendToQueue as ReturnType<typeof vi.fn>).mock.calls[0][0],
    ).toBe('c.unit.t.unit.delay.100');
    expect(state.transactions).toBe(1);
    expect(state.applies.every((a) => a.envelope.id === event.id)).toBe(true);

    // Attempt 2 (after the delay queue): a clean first application
    deliver(createMockMessage(JSON.stringify(event)));
    await vi.waitFor(() => expect(state.applies).toHaveLength(1));
    expect(state.transactions).toBe(2);
    expect(channel.ack).toHaveBeenCalledTimes(1); // only attempt 2 acked
  });

  it('forwards the queue-specific prefetch to the channel', async () => {
    const state: TestState = {
      txInserted: [],
      transactions: 0,
      applies: [],
      failFirstApply: false,
    };
    const { client } = makeClient(state);
    const channel = createMockChannel();
    const consumer = new TestIdempotentConsumer(
      channel,
      'c.unit.prefetch',
      'c.unit.prefetch.dlq',
      { consumerName: 'unit-prefetch', client, prefetch: 3 },
      state,
    );

    await consumer.start();

    expect(channel.prefetch).toHaveBeenCalledWith(3);
  });

  it('rejects consumer names that cannot persist in VarChar(80)', () => {
    const { client } = makeClient({
      txInserted: [],
      transactions: 0,
      applies: [],
      failFirstApply: false,
    });
    expect(
      () =>
        new TestIdempotentConsumer(
          createMockChannel(),
          'q',
          'q.dlq',
          { consumerName: 'x'.repeat(81), client },
          { txInserted: [], transactions: 0, applies: [], failFirstApply: false },
        ),
    ).toThrow(/1\.\.80/);
  });
});
