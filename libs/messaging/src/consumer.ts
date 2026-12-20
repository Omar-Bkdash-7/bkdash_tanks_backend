import type { ConfirmChannel, ConsumeMessage, Options } from 'amqplib';
import { eventsFailedTotal, eventsProcessedTotal } from '@bkdash/common';
import { parseEventEnvelope, type EventEnvelope } from '@bkdash/contracts';
import { InFlight } from './drain.js';
import { RETRY_DELAYS_MS, delayQueueName } from './topology.js';

/** Default unacked-delivery window of one consumer queue (12-events.md). */
export const DEFAULT_PREFETCH = 10;

export interface EventConsumerOptions {
  /**
   * Maximum unacknowledged deliveries the broker hands to this queue at once
   * (`channel.prefetch`). Defaults to {@link DEFAULT_PREFETCH}; must be a
   * positive integer. Per queue, so a slow handler or large payloads on one
   * queue cannot hold every other queue's slots.
   */
  prefetch?: number;
}

/**
 * An error that can NEVER succeed on retry: the message itself says something
 * the consumer cannot honour (a currency with no account, a reference to a
 * document that does not exist). It goes straight to the DLQ — the three delay
 * retries would re-read the same unchanged data and only delay the alert.
 *
 * This is for a message the system will not accept, NOT for a dependency that
 * is momentarily down: a database or Redis failure must keep its retries.
 */
export class PoisonMessageError extends Error {
  readonly poison = true;

  constructor(message: string) {
    super(message);
    this.name = 'PoisonMessageError';
  }
}

/**
 * Abstract base class for event consumers (docs/design/12-events.md retry
 * policy): manual ack on a confirm channel, configurable prefetch (default
 * 10), retry tracking via x-retry-count header.
 *
 * - Parse failure (invalid JSON or envelope): straight to DLQ, no retries.
 * - Handler failure: publish to delay queue (attempts 0-2) or DLQ (attempt 3+),
 *   wait for the broker's publisher confirm, then ack the original.
 * - If the retry/DLQ publish is not confirmed, the original is never acked:
 *   it is requeued (or redelivered when the channel closes), so a broker blip
 *   between publish and ack cannot lose the message.
 * - Never ack after an unconfirmed publish; DLQ messages preserve all original
 *   headers plus x-retry-count and x-error-reason.
 */
export abstract class EventConsumer {
  protected readonly channel: ConfirmChannel;
  protected readonly queue: string;
  protected readonly dlq: string;
  protected readonly retryDelaysMs: readonly number[];
  protected readonly delayQueues: string[];
  private readonly prefetch: number;
  private consumerTag?: string;
  private readonly inFlight = new InFlight();

  constructor(
    channel: ConfirmChannel,
    queue: string,
    dlq: string,
    retryDelaysMs: readonly number[] = RETRY_DELAYS_MS,
    options: EventConsumerOptions = {},
  ) {
    const prefetch = options.prefetch ?? DEFAULT_PREFETCH;
    if (!Number.isInteger(prefetch) || prefetch < 1) {
      throw new Error(
        `EventConsumer: prefetch must be a positive integer (got ${String(prefetch)})`,
      );
    }
    this.channel = channel;
    this.queue = queue;
    this.dlq = dlq;
    this.retryDelaysMs = retryDelaysMs;
    this.delayQueues = retryDelaysMs.map((delayMs) =>
      delayQueueName(queue, delayMs),
    );
    this.prefetch = prefetch;
  }

  /** Subclasses implement the business logic here. */
  protected abstract handleEnvelope(envelope: EventEnvelope): Promise<void>;

  /** Starts consuming with this queue's prefetch and returns the consumer tag. */
  async start(): Promise<string> {
    await this.channel.prefetch(this.prefetch);
    const { consumerTag } = await this.channel.consume(
      this.queue,
      (message) => {
        if (message !== null) {
          this.inFlight.add(this.processMessage(message));
        }
      },
      { noAck: false },
    );
    this.consumerTag = consumerTag;
    return consumerTag;
  }

  /**
   * Cancels the consumer and lets the handlers already delivered finish
   * (M6.2). A handler cancelled mid-transaction would lose its ack and be
   * redelivered; a bounded wait keeps a dead dependency from holding the pod
   * past its termination grace period.
   */
  async stop(
    consumerTag: string | undefined = this.consumerTag,
    drainTimeoutMs?: number,
  ): Promise<void> {
    this.consumerTag = undefined;
    if (consumerTag !== undefined) {
      await this.channel.cancel(consumerTag).catch(() => undefined);
    }
    await this.inFlight.drain(drainTimeoutMs);
  }

  private async processMessage(message: ConsumeMessage): Promise<void> {
    const retryCount =
      (message.properties.headers?.['x-retry-count'] as number | undefined) ??
      0;

    try {
      const text = message.content.toString('utf8');
      const parsed: unknown = JSON.parse(text);
      const envelope = parseEventEnvelope(parsed);
      await this.handleEnvelope(envelope);
      await this.channel.ack(message);
      eventsProcessedTotal.inc({ event: envelope.type });
    } catch (error) {
      await this.handleFailure(message, retryCount, error);
    }
  }

  private async handleFailure(
    message: ConsumeMessage,
    retryCount: number,
    error: unknown,
  ): Promise<void> {
    const reason = error instanceof Error ? error.message : String(error);
    // The routing key is the full event name; a parse failure has no envelope
    // to read it from, so the key is the only label available either way.
    const event = message.fields.routingKey || 'unknown';

    // Poison message (parse/validation failure) or exhausted retries → DLQ
    const toDlq =
      this.isPoisonMessage(error) || retryCount >= this.retryDelaysMs.length;

    try {
      if (toDlq) {
        await this.sendToDlq(message, retryCount, reason);
      } else {
        await this.sendToDelayQueue(message, retryCount);
      }
    } catch (publishError) {
      // The copy is not confirmed: never ack the original. Requeue it when
      // the channel is still open; if the channel already closed, the broker
      // requeues every unacked delivery itself.
      try {
        this.channel.nack(message, false, true);
      } catch {
        // Channel closed: requeue follows the channel teardown.
      }
      throw publishError;
    }

    // Only acked after the broker confirmed the retry/DLQ copy exists.
    await this.channel.ack(message);
    eventsFailedTotal.inc({ event, reason: toDlq ? 'dlq' : 'retry' });
  }

  private isPoisonMessage(error: unknown): boolean {
    if (error instanceof PoisonMessageError) return true;
    if (
      typeof error === 'object' &&
      error !== null &&
      (error as { poison?: unknown }).poison === true
    ) {
      return true;
    }
    if (error instanceof Error) {
      // JSON parse errors
      if (error instanceof SyntaxError) return true;
      // Zod validation errors have a name property
      if (error.name === 'ZodError') return true;
    }
    return false;
  }

  private async sendToDelayQueue(
    message: ConsumeMessage,
    retryCount: number,
  ): Promise<void> {
    const delayQueue = this.delayQueues[retryCount];
    const headers = {
      ...message.properties.headers,
      'x-retry-count': retryCount + 1,
    };

    await this.publishConfirmed(delayQueue, message.content, {
      headers,
      persistent: true,
    });
  }

  private async sendToDlq(
    message: ConsumeMessage,
    retryCount: number,
    reason: string,
  ): Promise<void> {
    const headers = {
      ...message.properties.headers,
      'x-retry-count': retryCount,
      'x-error-reason': reason,
    };

    await this.publishConfirmed(this.dlq, message.content, {
      headers,
      persistent: true,
    });
  }

  /**
   * Sends one message through the confirm channel and resolves only once the
   * broker confirms it. A nack, a closed channel or a synchronous publish
   * failure rejects so the caller leaves the original delivery unacked.
   */
  private publishConfirmed(
    queue: string,
    content: Buffer,
    options: Options.Publish,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const settle = (error: unknown): void => {
        if (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        } else {
          resolve();
        }
      };
      try {
        this.channel.sendToQueue(queue, content, options, settle);
      } catch (error) {
        settle(error);
      }
    });
  }
}
