import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ConfirmChannel, ConsumeMessage } from 'amqplib';
import { EventConsumer, PoisonMessageError } from './consumer.js';
import type { EventEnvelope } from '@bkdash/contracts';

class TestConsumer extends EventConsumer {
  public handleEnvelopeMock = vi.fn<
    (envelope: EventEnvelope) => Promise<void>
  >();

  protected async handleEnvelope(envelope: EventEnvelope): Promise<void> {
    await this.handleEnvelopeMock(envelope);
  }
}

function createMockChannel(): ConfirmChannel {
  return {
    prefetch: vi.fn().mockResolvedValue(undefined),
    consume: vi
      .fn()
      .mockResolvedValue({ consumerTag: 'test-consumer-tag' } as never),
    cancel: vi.fn().mockResolvedValue(undefined),
    ack: vi.fn(),
    nack: vi.fn(),
    sendToQueue: vi.fn(
      (
        _queue: string,
        _content: Buffer,
        _options: unknown,
        callback?: (error: unknown) => void,
      ) => {
        callback?.(null);
        return true;
      },
    ),
  } as unknown as ConfirmChannel;
}

function createMockMessage(
  content: string,
  headers: Record<string, unknown> = {},
): ConsumeMessage {
  return {
    content: Buffer.from(content, 'utf8'),
    properties: { headers },
    fields: {},
  } as ConsumeMessage;
}

const validEnvelope: EventEnvelope = {
  id: '01932e5d-5b2e-7890-abcd-0123456789ab',
  type: 'test.event.created.v1',
  version: 1,
  occurredAt: '2025-01-15T12:00:00Z',
  producer: 'test',
  correlationId: 'corr-123',
  actor: {},
  data: { key: 'value' },
};

describe('EventConsumer', () => {
  let channel: ConfirmChannel;
  let consumer: TestConsumer;
  let consumeCallback: (message: ConsumeMessage | null) => void;

  beforeEach(() => {
    channel = createMockChannel();
    consumer = new TestConsumer(
      channel,
      'test.queue',
      'test.queue.dlq',
      [5000, 30000, 300000],
    );

    // Capture the consume callback
    vi.mocked(channel.consume).mockImplementation(
      async (_queue, callback, _options) => {
        consumeCallback = callback as (message: ConsumeMessage | null) => void;
        return { consumerTag: 'test-consumer-tag' } as never;
      },
    );
  });

  describe('start', () => {
    it('sets prefetch 10 by default and starts consuming', async () => {
      const tag = await consumer.start();

      expect(channel.prefetch).toHaveBeenCalledWith(10);
      expect(channel.consume).toHaveBeenCalledWith(
        'test.queue',
        expect.any(Function),
        { noAck: false },
      );
      expect(tag).toBe('test-consumer-tag');
    });

    it('uses a queue-specific prefetch', async () => {
      const configured = new TestConsumer(
        channel,
        'test.queue',
        'test.queue.dlq',
        [5000],
        { prefetch: 25 },
      );

      const tag = await configured.start();

      expect(channel.prefetch).toHaveBeenCalledWith(25);
      expect(tag).toBe('test-consumer-tag');
    });

    it('rejects non-positive or fractional prefetch values', () => {
      for (const prefetch of [0, -1, 1.5, Number.NaN]) {
        expect(
          () =>
            new TestConsumer(channel, 'q', 'q.dlq', [5000], { prefetch }),
        ).toThrow(/prefetch/);
      }
    });
  });

  describe('stop', () => {
    it('cancels the consumer by tag', async () => {
      await consumer.stop('test-consumer-tag');

      expect(channel.cancel).toHaveBeenCalledWith('test-consumer-tag');
    });

    it('lets an in-flight handler finish before it resolves (M6.2)', async () => {
      await consumer.start();
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      consumer.handleEnvelopeMock.mockImplementation(async () => {
        await gate;
      });
      const message = createMockMessage(JSON.stringify(validEnvelope));

      consumeCallback(message);
      const stopped = consumer.stop();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(channel.ack).not.toHaveBeenCalled();

      release();
      await stopped;

      expect(channel.ack).toHaveBeenCalledWith(message);
    });
  });

  describe('message processing', () => {
    beforeEach(async () => {
      await consumer.start();
    });

    it('acks a successfully processed message', async () => {
      consumer.handleEnvelopeMock.mockResolvedValue(undefined);
      const message = createMockMessage(JSON.stringify(validEnvelope));

      consumeCallback(message);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(consumer.handleEnvelopeMock).toHaveBeenCalledWith(validEnvelope);
      expect(channel.ack).toHaveBeenCalledWith(message);
      expect(channel.sendToQueue).not.toHaveBeenCalled();
    });

    it('sends invalid JSON to DLQ and acks (no retry)', async () => {
      const message = createMockMessage('not-json');

      consumeCallback(message);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(consumer.handleEnvelopeMock).not.toHaveBeenCalled();
      expect(channel.sendToQueue).toHaveBeenCalledWith(
        'test.queue.dlq',
        message.content,
        {
          headers: {
            'x-retry-count': 0,
            'x-error-reason': expect.stringContaining(''),
          },
          persistent: true,
        },
        expect.any(Function),
      );
      expect(channel.ack).toHaveBeenCalledWith(message);
    });

    it('sends invalid envelope to DLQ and acks (no retry)', async () => {
      const invalidEnvelope = { ...validEnvelope, type: 'invalid-type' };
      const message = createMockMessage(JSON.stringify(invalidEnvelope));

      consumeCallback(message);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(consumer.handleEnvelopeMock).not.toHaveBeenCalled();
      expect(channel.sendToQueue).toHaveBeenCalledWith(
        'test.queue.dlq',
        message.content,
        {
          headers: {
            'x-retry-count': 0,
            'x-error-reason': expect.stringContaining(''),
          },
          persistent: true,
        },
        expect.any(Function),
      );
      expect(channel.ack).toHaveBeenCalledWith(message);
    });

    it('sends a poison error straight to the DLQ, with no retries', async () => {
      consumer.handleEnvelopeMock.mockRejectedValue(
        new PoisonMessageError('no default account for EUR'),
      );
      const message = createMockMessage(JSON.stringify(validEnvelope));

      consumeCallback(message);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(channel.sendToQueue).toHaveBeenCalledWith(
        'test.queue.dlq',
        message.content,
        {
          headers: {
            'x-retry-count': 0,
            'x-error-reason': 'no default account for EUR',
          },
          persistent: true,
        },
        expect.any(Function),
      );
      expect(channel.ack).toHaveBeenCalledWith(message);
    });

    it('routes to delay queue on first failure (attempt 0)', async () => {
      consumer.handleEnvelopeMock.mockRejectedValue(new Error('Handler error'));
      const message = createMockMessage(JSON.stringify(validEnvelope));

      consumeCallback(message);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(channel.sendToQueue).toHaveBeenCalledWith(
        'test.queue.delay.5000',
        message.content,
        {
          headers: { 'x-retry-count': 1 },
          persistent: true,
        },
        expect.any(Function),
      );
      expect(channel.ack).toHaveBeenCalledWith(message);
    });

    it('routes to delay queue on second failure (attempt 1)', async () => {
      consumer.handleEnvelopeMock.mockRejectedValue(new Error('Handler error'));
      const message = createMockMessage(JSON.stringify(validEnvelope), {
        'x-retry-count': 1,
      });

      consumeCallback(message);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(channel.sendToQueue).toHaveBeenCalledWith(
        'test.queue.delay.30000',
        message.content,
        {
          headers: { 'x-retry-count': 2 },
          persistent: true,
        },
        expect.any(Function),
      );
      expect(channel.ack).toHaveBeenCalledWith(message);
    });

    it('routes to delay queue on third failure (attempt 2)', async () => {
      consumer.handleEnvelopeMock.mockRejectedValue(new Error('Handler error'));
      const message = createMockMessage(JSON.stringify(validEnvelope), {
        'x-retry-count': 2,
      });

      consumeCallback(message);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(channel.sendToQueue).toHaveBeenCalledWith(
        'test.queue.delay.300000',
        message.content,
        {
          headers: { 'x-retry-count': 3 },
          persistent: true,
        },
        expect.any(Function),
      );
      expect(channel.ack).toHaveBeenCalledWith(message);
    });

    it('routes to DLQ after fourth failure (attempt 3)', async () => {
      consumer.handleEnvelopeMock.mockRejectedValue(new Error('Handler error'));
      const message = createMockMessage(JSON.stringify(validEnvelope), {
        'x-retry-count': 3,
        'original-header': 'preserved',
      });

      consumeCallback(message);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(channel.sendToQueue).toHaveBeenCalledWith(
        'test.queue.dlq',
        message.content,
        {
          headers: {
            'x-retry-count': 3,
            'original-header': 'preserved',
            'x-error-reason': 'Handler error',
          },
          persistent: true,
        },
        expect.any(Function),
      );
      expect(channel.ack).toHaveBeenCalledWith(message);
    });

    it('preserves original headers when routing to delay queue', async () => {
      consumer.handleEnvelopeMock.mockRejectedValue(new Error('Handler error'));
      const message = createMockMessage(JSON.stringify(validEnvelope), {
        'x-retry-count': 1,
        'custom-header': 'value',
      });

      consumeCallback(message);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(channel.sendToQueue).toHaveBeenCalledWith(
        'test.queue.delay.30000',
        message.content,
        {
          headers: {
            'x-retry-count': 2,
            'custom-header': 'value',
          },
          persistent: true,
        },
        expect.any(Function),
      );
      expect(channel.ack).toHaveBeenCalledWith(message);
    });

    it('acks the original only after the retry publish is confirmed', async () => {
      consumer.handleEnvelopeMock.mockRejectedValue(new Error('Handler error'));
      let confirm: ((error: unknown) => void) | undefined;
      vi.mocked(channel.sendToQueue).mockImplementation(
        (_queue, _content, _options, callback) => {
          confirm = (error: unknown) =>
            callback?.(error, undefined as never);
          return true;
        },
      );
      const message = createMockMessage(JSON.stringify(validEnvelope));

      consumeCallback(message);
      await vi.waitFor(() => expect(confirm).toBeDefined());

      expect(channel.ack).not.toHaveBeenCalled();
      confirm?.(null);
      await vi.waitFor(() =>
        expect(channel.ack).toHaveBeenCalledWith(message),
      );
      expect(channel.nack).not.toHaveBeenCalled();
    });

    it('does not ack and requeues the original when the DLQ publish is nacked', async () => {
      consumer.handleEnvelopeMock.mockRejectedValue(
        new PoisonMessageError('bad payload'),
      );
      vi.mocked(channel.sendToQueue).mockImplementation(
        (_queue, _content, _options, callback) => {
          callback?.(new Error('message nacked'), undefined as never);
          return true;
        },
      );
      const message = createMockMessage(JSON.stringify(validEnvelope));

      consumeCallback(message);
      await vi.waitFor(() =>
        expect(channel.nack).toHaveBeenCalledWith(message, false, true),
      );

      expect(channel.ack).not.toHaveBeenCalled();
    });

    it('requeues the original when sendToQueue throws synchronously', async () => {
      consumer.handleEnvelopeMock.mockRejectedValue(new Error('Handler error'));
      vi.mocked(channel.sendToQueue).mockImplementation(() => {
        throw new Error('channel is closed');
      });
      const message = createMockMessage(JSON.stringify(validEnvelope));

      consumeCallback(message);
      await vi.waitFor(() =>
        expect(channel.nack).toHaveBeenCalledWith(message, false, true),
      );

      expect(channel.ack).not.toHaveBeenCalled();
    });
  });
});
