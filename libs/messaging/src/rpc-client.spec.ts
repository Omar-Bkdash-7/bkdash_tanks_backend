import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Channel, ConsumeMessage } from 'amqplib';
import {
  RpcBackpressureError,
  RpcClient,
  RpcTimeoutError,
  RpcUnavailableError,
} from './rpc-client.js';

type MockChannel = Channel & EventEmitter;

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

function createMockChannel(): MockChannel {
  return Object.assign(new EventEmitter(), {
    consume: vi
      .fn()
      .mockResolvedValue({ consumerTag: 'test-consumer-tag' } as never),
    cancel: vi.fn().mockResolvedValue(undefined),
    publish: vi.fn().mockReturnValue(true),
  }) as unknown as MockChannel;
}

function createMockReply(
  correlationId: string,
  content: Record<string, unknown>,
): ConsumeMessage {
  return {
    content: Buffer.from(JSON.stringify(content), 'utf8'),
    properties: { correlationId },
    fields: {},
  } as ConsumeMessage;
}

function publishCorrelationId(channel: MockChannel, callIndex: number): string {
  const call = vi.mocked(channel.publish).mock.calls[callIndex];
  const correlationId = call?.[3]?.correlationId;
  if (typeof correlationId !== 'string') {
    throw new Error(`publish ${callIndex} has no correlationId`);
  }
  return correlationId;
}

describe('RpcClient', () => {
  let channel: MockChannel;
  let client: RpcClient;
  let consumeCallback: (message: ConsumeMessage | null) => void;

  beforeEach(() => {
    vi.useFakeTimers();
    channel = createMockChannel();
    client = new RpcClient(channel, 5000);

    // Capture the consume callback
    vi.mocked(channel.consume).mockImplementation(
      async (_queue, callback, _options) => {
        consumeCallback = callback as (message: ConsumeMessage | null) => void;
        return { consumerTag: 'test-consumer-tag' } as never;
      },
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('start', () => {
    it('starts consuming from Direct Reply-To queue', async () => {
      await client.start();

      expect(channel.consume).toHaveBeenCalledWith(
        'amq.rabbitmq.reply-to',
        expect.any(Function),
        { noAck: true },
      );
    });
  });

  describe('stop', () => {
    it('cancels the reply consumer', async () => {
      await client.start();
      await client.stop();

      expect(channel.cancel).toHaveBeenCalledWith('test-consumer-tag');
    });
  });

  describe('request', () => {
    beforeEach(async () => {
      await client.start();
    });

    it('resolves when reply arrives with matching per-request correlationId', async () => {
      const requestPromise = client.request(
        'test.exchange',
        'test.routing.key',
        { data: 'request' },
        { correlationId: 'corr-123' },
      );

      const requestId = publishCorrelationId(channel, 0);
      expect(requestId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
      expect(requestId).not.toBe('corr-123');
      expect(channel.publish).toHaveBeenCalledWith(
        'test.exchange',
        'test.routing.key',
        Buffer.from(JSON.stringify({ data: 'request' }), 'utf8'),
        {
          replyTo: 'amq.rabbitmq.reply-to',
          correlationId: requestId,
          contentType: 'application/json',
          persistent: false,
          headers: { 'x-correlation-id': 'corr-123' },
        },
      );

      const reply = createMockReply(requestId, {
        result: { data: 'response' },
      });
      consumeCallback(reply);
      await vi.runAllTimersAsync();

      await expect(requestPromise).resolves.toEqual({ data: 'response' });
    });

    it('rejects after timeout and cleans up pending map', async () => {
      const requestPromise = client.request(
        'test.exchange',
        'test.routing.key',
        { data: 'request' },
        { correlationId: 'corr-timeout', timeoutMs: 500 },
      );
      const requestId = publishCorrelationId(channel, 0);
      // Attach the rejection expectation synchronously: the timer fires during
      // advanceTimersByTimeAsync below, before any later await would.
      const assertion = expect(requestPromise).rejects.toMatchObject({
        message: 'RPC request timeout after 500ms (correlationId: corr-timeout)',
        correlationId: 'corr-timeout',
        requestId,
      });

      await vi.advanceTimersByTimeAsync(500);

      await assertion;

      // Verify pending map is cleaned up (late reply should be ignored)
      const lateReply = createMockReply(requestId, {
        result: { data: 'late' },
      });
      expect(() => consumeCallback(lateReply)).not.toThrow();
    });

    it('uses the per-request id in the timeout error when no trace id was supplied', async () => {
      const requestPromise = client.request(
        'test.exchange',
        'test.routing.key',
        { data: 'request' },
        { timeoutMs: 500 },
      );
      const requestId = publishCorrelationId(channel, 0);
      const assertion = expect(requestPromise).rejects.toMatchObject({
        message: `RPC request timeout after 500ms (correlationId: ${requestId})`,
        correlationId: requestId,
        requestId,
      });

      await vi.advanceTimersByTimeAsync(500);
      await assertion;
    });

    it('handles concurrent requests without cross-contamination', async () => {
      const request1 = client.request(
        'test.exchange',
        'key1',
        { data: 'req1' },
        { correlationId: 'corr-1' },
      );
      const request2 = client.request(
        'test.exchange',
        'key2',
        { data: 'req2' },
        { correlationId: 'corr-2' },
      );
      const request3 = client.request(
        'test.exchange',
        'key3',
        { data: 'req3' },
        { correlationId: 'corr-3' },
      );
      const [id1, id2, id3] = [0, 1, 2].map((index) =>
        publishCorrelationId(channel, index),
      );

      // Reply to all requests before advancing timers
      consumeCallback(createMockReply(id2, { result: 'response-2' }));
      consumeCallback(createMockReply(id3, { result: 'response-3' }));
      consumeCallback(createMockReply(id1, { result: 'response-1' }));

      await vi.runAllTimersAsync();

      await expect(request1).resolves.toBe('response-1');
      await expect(request2).resolves.toBe('response-2');
      await expect(request3).resolves.toBe('response-3');
    });

    it('keeps concurrent requests sharing one trace correlationId apart', async () => {
      const request1 = client.request(
        'test.exchange',
        'key1',
        { data: 'req1' },
        { correlationId: 'trace-shared' },
      );
      const request2 = client.request(
        'test.exchange',
        'key2',
        { data: 'req2' },
        { correlationId: 'trace-shared' },
      );
      const request3 = client.request(
        'test.exchange',
        'key3',
        { data: 'req3' },
        { correlationId: 'trace-shared' },
      );
      const ids = [0, 1, 2].map((index) =>
        publishCorrelationId(channel, index),
      );
      expect(new Set(ids).size).toBe(3);
      for (const options of vi.mocked(channel.publish).mock.calls) {
        expect(options[3]?.headers).toEqual({
          'x-correlation-id': 'trace-shared',
        });
      }

      // Replies arrive in a different order than the requests were sent.
      consumeCallback(createMockReply(ids[2], { result: 'response-3' }));
      consumeCallback(createMockReply(ids[0], { result: 'response-1' }));
      consumeCallback(createMockReply(ids[1], { result: 'response-2' }));

      await vi.runAllTimersAsync();

      await expect(request1).resolves.toBe('response-1');
      await expect(request2).resolves.toBe('response-2');
      await expect(request3).resolves.toBe('response-3');
    });

    it('rejects when reply contains error field', async () => {
      const requestPromise = client.request(
        'test.exchange',
        'test.routing.key',
        { data: 'request' },
        { correlationId: 'corr-error' },
      );
      const requestId = publishCorrelationId(channel, 0);

      const reply = createMockReply(requestId, {
        error: 'Server-side error occurred',
      });
      consumeCallback(reply);

      await expect(requestPromise).rejects.toThrow('Server-side error occurred');
      await vi.runAllTimersAsync();
    });

    it('generates a per-request correlationId and omits the trace header when not provided', async () => {
      const requestPromise = client.request('test.exchange', 'test.key', {
        data: 'request',
      });

      // Extract the generated correlationId from the publish call
      const publishCall = vi.mocked(channel.publish).mock.calls[0];
      const correlationId = publishCall[3]?.correlationId as string;
      expect(correlationId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
      expect(publishCall[3]?.headers).toBeUndefined();

      // Send reply with the generated correlationId
      const reply = createMockReply(correlationId, { result: 'success' });
      consumeCallback(reply);
      await vi.runAllTimersAsync();

      await expect(requestPromise).resolves.toBe('success');
    });

    it('ignores replies with no correlationId', async () => {
      const requestPromise = client.request(
        'test.exchange',
        'test.key',
        { data: 'request' },
        { correlationId: 'corr-valid' },
      );
      const requestId = publishCorrelationId(channel, 0);

      // Send reply with no correlationId
      const invalidReply = {
        content: Buffer.from(JSON.stringify({ result: 'data' }), 'utf8'),
        properties: {},
        fields: {},
      } as ConsumeMessage;
      consumeCallback(invalidReply);

      // Now send valid reply
      const validReply = createMockReply(requestId, { result: 'data' });
      consumeCallback(validReply);
      await vi.runAllTimersAsync();

      await expect(requestPromise).resolves.toBe('data');
    });

    it('ignores replies for unknown correlationIds', async () => {
      const requestPromise = client.request(
        'test.exchange',
        'test.key',
        { data: 'request' },
        { correlationId: 'corr-known' },
      );
      const requestId = publishCorrelationId(channel, 0);

      // A reply keyed by the caller's trace id no longer matches the request.
      const traceKeyedReply = createMockReply('corr-known', {
        result: 'wrong',
      });
      expect(() => consumeCallback(traceKeyedReply)).not.toThrow();

      // Send reply for different correlationId
      const unknownReply = createMockReply('corr-unknown', { result: 'data' });
      expect(() => consumeCallback(unknownReply)).not.toThrow();

      // Send valid reply
      const knownReply = createMockReply(requestId, { result: 'data' });
      consumeCallback(knownReply);
      await vi.runAllTimersAsync();

      await expect(requestPromise).resolves.toBe('data');
    });

    it('rejects when reply is invalid JSON', async () => {
      const requestPromise = client.request(
        'test.exchange',
        'test.key',
        { data: 'request' },
        { correlationId: 'corr-bad-json' },
      );
      const requestId = publishCorrelationId(channel, 0);

      const badReply = {
        content: Buffer.from('not-json', 'utf8'),
        properties: { correlationId: requestId },
        fields: {},
      } as ConsumeMessage;
      consumeCallback(badReply);

      await expect(requestPromise).rejects.toThrow();
      await vi.runAllTimersAsync();
    });

    it('rejects and clears the pending timer when publish throws', async () => {
      vi.mocked(channel.publish).mockImplementation(() => {
        throw new Error('channel is closed');
      });

      const requestPromise = client.request(
        'test.exchange',
        'test.routing.key',
        { data: 'request' },
        { correlationId: 'corr-publish-throw' },
      );

      await expect(requestPromise).rejects.toBeInstanceOf(RpcUnavailableError);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('does not delay a reply behind the drain wait', async () => {
      vi.mocked(channel.publish).mockReturnValue(false);

      const requestPromise = client.request(
        'test.exchange',
        'test.routing.key',
        { data: 'request' },
        { correlationId: 'corr-fast' },
      );

      consumeCallback(
        createMockReply(publishCorrelationId(channel, 0), { result: 'fast' }),
      );
      await expect(requestPromise).resolves.toBe('fast');

      // Let the shared drain wait settle so no fake timer outlives the test.
      channel.emit('drain');
    });

    it('waits for drain before publishing the next request', async () => {
      vi.mocked(channel.publish)
        .mockReturnValueOnce(false)
        .mockReturnValue(true);

      const first = client.request(
        'test.exchange',
        'key1',
        { data: 'one' },
        { correlationId: 'corr-first' },
      );
      consumeCallback(
        createMockReply(publishCorrelationId(channel, 0), { result: 'first' }),
      );
      await expect(first).resolves.toBe('first');
      expect(channel.publish).toHaveBeenCalledTimes(1);

      const second = client.request(
        'test.exchange',
        'key2',
        { data: 'two' },
        { correlationId: 'corr-second' },
      );
      expect(channel.publish).toHaveBeenCalledTimes(1);

      channel.emit('drain');
      await flushMicrotasks();
      expect(channel.publish).toHaveBeenCalledTimes(2);

      consumeCallback(
        createMockReply(publishCorrelationId(channel, 1), { result: 'second' }),
      );
      await expect(second).resolves.toBe('second');
    });

    it('rejects waiting requests with RpcBackpressureError when the channel never drains', async () => {
      client = new RpcClient(channel, 5000, 100);
      await client.start();
      vi.mocked(channel.publish).mockReturnValue(false);

      const first = client.request(
        'test.exchange',
        'key1',
        { data: 'one' },
        { correlationId: 'corr-first' },
      );
      const second = client.request(
        'test.exchange',
        'key2',
        { data: 'two' },
        { correlationId: 'corr-second' },
      );
      const assertion = expect(second).rejects.toBeInstanceOf(
        RpcBackpressureError,
      );

      await vi.advanceTimersByTimeAsync(100);
      await assertion;

      // The first message was already buffered and still answers normally.
      consumeCallback(
        createMockReply(publishCorrelationId(channel, 0), { result: 'first' }),
      );
      await expect(first).resolves.toBe('first');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('shares one drain wait across concurrent requests', async () => {
      vi.mocked(channel.publish)
        .mockReturnValueOnce(false)
        .mockReturnValue(true);

      const first = client.request(
        'test.exchange',
        'key1',
        { data: 'one' },
        { correlationId: 'corr-one' },
      );
      const second = client.request(
        'test.exchange',
        'key2',
        { data: 'two' },
        { correlationId: 'corr-two' },
      );
      const third = client.request(
        'test.exchange',
        'key3',
        { data: 'three' },
        { correlationId: 'corr-three' },
      );

      expect(channel.publish).toHaveBeenCalledTimes(1);
      expect(channel.listenerCount('drain')).toBe(1);

      channel.emit('drain');
      await flushMicrotasks();
      expect(channel.publish).toHaveBeenCalledTimes(3);

      consumeCallback(
        createMockReply(publishCorrelationId(channel, 0), { result: 'one' }),
      );
      consumeCallback(
        createMockReply(publishCorrelationId(channel, 1), { result: 'two' }),
      );
      consumeCallback(
        createMockReply(publishCorrelationId(channel, 2), { result: 'three' }),
      );

      await expect(first).resolves.toBe('one');
      await expect(second).resolves.toBe('two');
      await expect(third).resolves.toBe('three');
    });

    it('rejects with RpcUnavailableError when the channel closes while waiting to publish', async () => {
      vi.mocked(channel.publish).mockReturnValue(false);

      const first = client.request(
        'test.exchange',
        'key1',
        { data: 'one' },
        { correlationId: 'corr-first' },
      );
      const second = client.request(
        'test.exchange',
        'key2',
        { data: 'two' },
        { correlationId: 'corr-second' },
      );
      const assertion = expect(second).rejects.toBeInstanceOf(
        RpcUnavailableError,
      );

      channel.emit('close');
      await assertion;
      expect(channel.publish).toHaveBeenCalledTimes(1);

      consumeCallback(
        createMockReply(publishCorrelationId(channel, 0), { result: 'first' }),
      );
      await expect(first).resolves.toBe('first');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('times out a waiting request when its deadline passes before drain', async () => {
      client = new RpcClient(channel, 5000);
      await client.start();
      vi.mocked(channel.publish).mockReturnValue(false);

      const first = client.request(
        'test.exchange',
        'key1',
        { data: 'one' },
        { correlationId: 'corr-first' },
      );
      const second = client.request(
        'test.exchange',
        'key2',
        { data: 'two' },
        { correlationId: 'corr-second', timeoutMs: 50 },
      );
      const assertion = expect(second).rejects.toBeInstanceOf(RpcTimeoutError);

      await vi.advanceTimersByTimeAsync(50);
      await assertion;

      channel.emit('drain');
      consumeCallback(
        createMockReply(publishCorrelationId(channel, 0), { result: 'first' }),
      );
      await expect(first).resolves.toBe('first');
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
