import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Channel, ConsumeMessage } from 'amqplib';
import { RpcServer } from './rpc-server.js';

function createMockChannel(): Channel {
  return {
    assertQueue: vi.fn().mockResolvedValue(undefined),
    prefetch: vi.fn().mockResolvedValue(undefined),
    consume: vi
      .fn()
      .mockResolvedValue({ consumerTag: 'test-consumer-tag' } as never),
    cancel: vi.fn().mockResolvedValue(undefined),
    ack: vi.fn(),
    sendToQueue: vi.fn(),
  } as unknown as Channel;
}

function createMockRequest(
  content: string,
  replyTo: string,
  correlationId: string,
  headers?: Record<string, unknown>,
): ConsumeMessage {
  return {
    content: Buffer.from(content, 'utf8'),
    properties: {
      replyTo,
      correlationId,
      ...(headers === undefined ? {} : { headers }),
    },
    fields: {},
  } as ConsumeMessage;
}

describe('RpcServer', () => {
  let channel: Channel;
  let server: RpcServer;
  let consumeCallback: (message: ConsumeMessage | null) => void;

  beforeEach(() => {
    channel = createMockChannel();
    server = new RpcServer(channel);

    // Capture the consume callback
    vi.mocked(channel.consume).mockImplementation(
      async (_queue, callback, _options) => {
        consumeCallback = callback as (message: ConsumeMessage | null) => void;
        return { consumerTag: 'test-consumer-tag' } as never;
      },
    );
  });

  describe('serve', () => {
    it('asserts a durable classic queue with prefetch 1', async () => {
      const handler = vi.fn().mockResolvedValue({ data: 'response' });

      const tag = await server.serve('test.rpc.queue', handler);

      expect(channel.assertQueue).toHaveBeenCalledWith('test.rpc.queue', {
        durable: true,
      });
      expect(channel.prefetch).toHaveBeenCalledWith(1);
      expect(channel.consume).toHaveBeenCalledWith(
        'test.rpc.queue',
        expect.any(Function),
        { noAck: false },
      );
      expect(tag).toBe('test-consumer-tag');
    });
  });

  describe('stop', () => {
    it('cancels the consumer by tag', async () => {
      await server.stop('test-consumer-tag');

      expect(channel.cancel).toHaveBeenCalledWith('test-consumer-tag');
    });
  });

  describe('request processing', () => {
    let handler: ReturnType<
      typeof vi.fn<(req: unknown, ctx: unknown) => Promise<unknown>>
    >;

    beforeEach(async () => {
      handler = vi.fn<(req: unknown, ctx: unknown) => Promise<unknown>>();
      await server.serve('test.rpc.queue', handler);
    });

    it('sends result reply and acks on successful handler', async () => {
      handler.mockResolvedValue({ data: 'response' });

      const request = createMockRequest(
        JSON.stringify({ data: 'request' }),
        'reply.queue',
        'corr-123',
      );

      consumeCallback(request);
      await new Promise((resolve) => setImmediate(resolve));

      // The handler receives the request AND the trace context.
      expect(handler).toHaveBeenCalledWith(
        { data: 'request' },
        { correlationId: 'corr-123', messageId: undefined },
      );
      expect(channel.sendToQueue).toHaveBeenCalledWith(
        'reply.queue',
        Buffer.from(JSON.stringify({ result: { data: 'response' } }), 'utf8'),
        {
          correlationId: 'corr-123',
          contentType: 'application/json',
        },
      );
      expect(channel.ack).toHaveBeenCalledWith(request);
    });

    it('hands the handler the trace header while echoing the AMQP correlationId', async () => {
      handler.mockResolvedValue({ data: 'response' });

      const request = createMockRequest(
        JSON.stringify({ data: 'request' }),
        'reply.queue',
        'req-123',
        { 'x-correlation-id': 'trace-123' },
      );

      consumeCallback(request);
      await new Promise((resolve) => setImmediate(resolve));

      expect(handler).toHaveBeenCalledWith(
        { data: 'request' },
        { correlationId: 'trace-123', messageId: undefined },
      );
      expect(channel.sendToQueue).toHaveBeenCalledWith(
        'reply.queue',
        Buffer.from(JSON.stringify({ result: { data: 'response' } }), 'utf8'),
        {
          correlationId: 'req-123',
          contentType: 'application/json',
        },
      );
      expect(channel.ack).toHaveBeenCalledWith(request);
    });

    it('keeps one trace header apart across concurrent requests by reply key', async () => {
      handler.mockImplementation(async (req) => ({ echoed: req }));

      const requests = [1, 2, 3].map((n) =>
        createMockRequest(
          JSON.stringify({ n }),
          'reply.queue',
          `req-${n}`,
          { 'x-correlation-id': 'trace-shared' },
        ),
      );
      for (const request of requests) {
        consumeCallback(request);
      }
      await new Promise((resolve) => setImmediate(resolve));

      expect(handler).toHaveBeenCalledTimes(3);
      for (const call of vi.mocked(handler).mock.calls) {
        expect(call[1]).toEqual({
          correlationId: 'trace-shared',
          messageId: undefined,
        });
      }
      const replyCalls = vi.mocked(channel.sendToQueue).mock.calls;
      expect(replyCalls.map((call) => call[2]?.correlationId)).toEqual([
        'req-1',
        'req-2',
        'req-3',
      ]);
    });

    it('falls back to the AMQP correlationId when the trace header is unacceptable', async () => {
      handler.mockResolvedValue({ data: 'response' });

      const request = createMockRequest(
        JSON.stringify({ data: 'request' }),
        'reply.queue',
        'req-fallback',
        { 'x-correlation-id': 'bad trace\nvalue' },
      );

      consumeCallback(request);
      await new Promise((resolve) => setImmediate(resolve));

      expect(handler).toHaveBeenCalledWith(
        { data: 'request' },
        { correlationId: 'req-fallback', messageId: undefined },
      );
    });

    it('sends error reply and acks when handler throws', async () => {
      handler.mockRejectedValue(new Error('Handler failed'));

      const request = createMockRequest(
        JSON.stringify({ data: 'request' }),
        'reply.queue',
        'corr-456',
      );

      consumeCallback(request);
      await new Promise((resolve) => setImmediate(resolve));

      expect(handler).toHaveBeenCalledWith(
        { data: 'request' },
        { correlationId: 'corr-456', messageId: undefined },
      );
      expect(channel.sendToQueue).toHaveBeenCalledWith(
        'reply.queue',
        Buffer.from(JSON.stringify({ error: 'Handler failed' }), 'utf8'),
        {
          correlationId: 'corr-456',
          contentType: 'application/json',
        },
      );
      expect(channel.ack).toHaveBeenCalledWith(request);
    });

    it('sends error reply and acks when request is invalid JSON', async () => {
      const request = createMockRequest(
        'not-json',
        'reply.queue',
        'corr-789',
      );

      consumeCallback(request);
      await new Promise((resolve) => setImmediate(resolve));

      expect(handler).not.toHaveBeenCalled();
      expect(channel.sendToQueue).toHaveBeenCalledWith(
        'reply.queue',
        expect.any(Buffer),
        {
          correlationId: 'corr-789',
          contentType: 'application/json',
        },
      );

      // Verify error payload
      const sendCall = vi.mocked(channel.sendToQueue).mock.calls[0];
      const errorPayload = JSON.parse(sendCall[1].toString('utf8')) as {
        error?: string;
      };
      expect(errorPayload.error).toBeTruthy();

      expect(channel.ack).toHaveBeenCalledWith(request);
    });

    it('acks request without reply when replyTo is missing', async () => {
      handler.mockResolvedValue({ data: 'response' });

      const request = {
        content: Buffer.from(JSON.stringify({ data: 'request' }), 'utf8'),
        properties: { correlationId: 'corr-123' },
        fields: {},
      } as ConsumeMessage;

      consumeCallback(request);
      await new Promise((resolve) => setImmediate(resolve));

      expect(handler).toHaveBeenCalled();
      expect(channel.sendToQueue).not.toHaveBeenCalled();
      expect(channel.ack).toHaveBeenCalledWith(request);
    });

    it('acks request without reply when correlationId is missing', async () => {
      handler.mockResolvedValue({ data: 'response' });

      const request = {
        content: Buffer.from(JSON.stringify({ data: 'request' }), 'utf8'),
        properties: { replyTo: 'reply.queue' },
        fields: {},
      } as ConsumeMessage;

      consumeCallback(request);
      await new Promise((resolve) => setImmediate(resolve));

      expect(handler).toHaveBeenCalled();
      expect(channel.sendToQueue).not.toHaveBeenCalled();
      expect(channel.ack).toHaveBeenCalledWith(request);
    });

    it('handles multiple concurrent requests', async () => {
      handler
        .mockResolvedValueOnce({ id: 1 })
        .mockResolvedValueOnce({ id: 2 })
        .mockResolvedValueOnce({ id: 3 });

      const request1 = createMockRequest(
        JSON.stringify({ n: 1 }),
        'reply.queue',
        'corr-1',
      );
      const request2 = createMockRequest(
        JSON.stringify({ n: 2 }),
        'reply.queue',
        'corr-2',
      );
      const request3 = createMockRequest(
        JSON.stringify({ n: 3 }),
        'reply.queue',
        'corr-3',
      );

      consumeCallback(request1);
      consumeCallback(request2);
      consumeCallback(request3);
      await new Promise((resolve) => setImmediate(resolve));

      expect(handler).toHaveBeenCalledTimes(3);
      expect(channel.sendToQueue).toHaveBeenCalledTimes(3);
      expect(channel.ack).toHaveBeenCalledTimes(3);

      // Verify correlationIds match
      const calls = vi.mocked(channel.sendToQueue).mock.calls;
      expect(calls[0][2]?.correlationId).toBe('corr-1');
      expect(calls[1][2]?.correlationId).toBe('corr-2');
      expect(calls[2][2]?.correlationId).toBe('corr-3');
    });
  });
});
