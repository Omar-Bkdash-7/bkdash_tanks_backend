import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as amqp from 'amqplib';
import type { Channel, ChannelModel, ConfirmChannel } from 'amqplib';
import { startRabbitMq, type StartedRabbitMq } from '@bkdash/testing';
import { setupTopology } from './topology.js';
import { EventConsumer } from './consumer.js';
import type { EventEnvelope } from '@bkdash/contracts';

class FailingConsumer extends EventConsumer {
  public callCount = 0;

  protected async handleEnvelope(_envelope: EventEnvelope): Promise<void> {
    this.callCount++;
    throw new Error('Handler always fails');
  }
}

class SuccessfulConsumer extends EventConsumer {
  public callCount = 0;

  protected async handleEnvelope(_envelope: EventEnvelope): Promise<void> {
    this.callCount++;
  }
}

async function waitForMessage(
  channel: Channel,
  queue: string,
  timeoutMs: number = 5000,
): Promise<Buffer | null> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const message = await channel.get(queue, { noAck: true });
    if (message !== false) {
      return message.content;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return null;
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

describe('EventConsumer integration', () => {
  let rabbit: StartedRabbitMq;
  let connection: ChannelModel;
  let channel: ConfirmChannel;
  const queue = 'consumer.test';
  const dlq = 'consumer.test.dlq';

  beforeAll(async () => {
    rabbit = await startRabbitMq();
    connection = await amqp.connect(rabbit.url);
    channel = await connection.createConfirmChannel();

    await setupTopology(channel, {
      bindings: [
        { consumer: 'consumer', producer: 'test', patterns: ['test.#'] },
      ],
      retryDelaysMs: [100, 200, 500],
    });
  }, 30000);

  afterAll(async () => {
    await channel?.close();
    await connection?.close();
    await rabbit?.stop();
  });

  it(
    'reaches DLQ after exactly 4 attempts (1 + 3 retries)',
    async () => {
      const consumer = new FailingConsumer(channel, queue, dlq, [
        100, 200, 500,
      ]);
      const consumerTag = await consumer.start();

      // Publish a message
      await channel.publish(
        'bkdash.events',
        'test.event.created.v1',
        Buffer.from(JSON.stringify(validEnvelope), 'utf8'),
        { persistent: true },
      );

      // Wait for the message to reach DLQ (4 attempts with delays 100/200/500ms)
      const dlqMessage = await waitForMessage(channel, dlq, 3000);
      expect(dlqMessage).not.toBeNull();

      // Verify the handler was called exactly 4 times
      expect(consumer.callCount).toBe(4);

      await consumer.stop(consumerTag);
    },
    10000,
  );

  it(
    'successful handler consumes message once',
    async () => {
      const consumer = new SuccessfulConsumer(channel, queue, dlq, [
        100, 200, 500,
      ]);
      const consumerTag = await consumer.start();

      // Publish a message
      await channel.publish(
        'bkdash.events',
        'test.event.created.v1',
        Buffer.from(JSON.stringify(validEnvelope), 'utf8'),
        { persistent: true },
      );

      // Wait for processing
      await new Promise((resolve) => setTimeout(resolve, 500));

      // Verify the handler was called exactly once
      expect(consumer.callCount).toBe(1);

      // Verify no message in DLQ
      const dlqMessage = await channel.get(dlq, { noAck: true });
      expect(dlqMessage).toBe(false);

      await consumer.stop(consumerTag);
    },
    10000,
  );

  it(
    'poison message (invalid JSON) goes straight to DLQ',
    async () => {
      const consumer = new FailingConsumer(channel, queue, dlq, [
        100, 200, 500,
      ]);
      const consumerTag = await consumer.start();

      // Publish invalid JSON
      await channel.sendToQueue(
        queue,
        Buffer.from('not-json', 'utf8'),
        { persistent: true },
      );

      // Wait for the message to reach DLQ
      const dlqMessage = await waitForMessage(channel, dlq, 2000);
      expect(dlqMessage).not.toBeNull();
      expect(dlqMessage?.toString('utf8')).toBe('not-json');

      // Verify the handler was never called (poison message)
      expect(consumer.callCount).toBe(0);

      await consumer.stop(consumerTag);
    },
    10000,
  );

  it(
    'poison message (invalid envelope) goes straight to DLQ',
    async () => {
      const consumer = new SuccessfulConsumer(channel, queue, dlq, [
        100, 200, 500,
      ]);
      const consumerTag = await consumer.start();

      const invalidEnvelope = { ...validEnvelope, type: 'invalid-type' };

      // Publish invalid envelope
      await channel.sendToQueue(
        queue,
        Buffer.from(JSON.stringify(invalidEnvelope), 'utf8'),
        { persistent: true },
      );

      // Wait for the message to reach DLQ
      const dlqMessage = await waitForMessage(channel, dlq, 2000);
      expect(dlqMessage).not.toBeNull();

      // Verify the handler was never called (poison message)
      expect(consumer.callCount).toBe(0);

      await consumer.stop(consumerTag);
    },
    10000,
  );
});
