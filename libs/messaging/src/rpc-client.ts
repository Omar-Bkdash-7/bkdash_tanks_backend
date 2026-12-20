import type { Channel, ConsumeMessage } from 'amqplib';
import { newEventId } from '@bkdash/contracts';

/** Direct Reply-To pseudo-queue for efficient RPC replies. */
const REPLY_QUEUE = 'amq.rabbitmq.reply-to';

/**
 * How long a publish may wait for the channel's write buffer to drain before
 * the request fails. Shorter than the default request timeout so a saturated
 * channel is reported as backpressure instead of a generic timeout.
 */
const DEFAULT_BACKPRESSURE_TIMEOUT_MS = 2_000;

export interface RpcRequestOptions {
  /** Override default timeout for this request. */
  timeoutMs?: number;
  /** Provide explicit correlation id (defaults to generated UUID v7). */
  correlationId?: string;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/** A request that did not receive its reply before its deadline. */
export class RpcTimeoutError extends Error {
  readonly correlationId: string;
  readonly timeoutMs: number;

  constructor(timeoutMs: number, correlationId: string) {
    super(
      `RPC request timeout after ${timeoutMs}ms (correlationId: ${correlationId})`,
    );
    this.name = 'RpcTimeoutError';
    this.timeoutMs = timeoutMs;
    this.correlationId = correlationId;
  }
}

/** The channel cannot accept more publishes right now. */
export class RpcUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RpcUnavailableError';
  }
}

/** The channel's write buffer did not drain within its deadline. */
export class RpcBackpressureError extends RpcUnavailableError {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`RPC channel did not drain within ${timeoutMs}ms`);
    this.name = 'RpcBackpressureError';
    this.timeoutMs = timeoutMs;
  }
}

/**
 * RPC client over RabbitMQ using Direct Reply-To (docs/design/16-libs.md):
 * one long-lived reply consumer, pending correlation ids, timeout handling.
 *
 * - Replies are matched by correlationId.
 * - Error responses (reply has `error` field) reject the promise.
 * - Timeout rejects and cleans up the pending map.
 * - A publish that throws rejects and cleans up its pending entry and timer.
 * - A full channel waits for `drain` (bounded) instead of buffering without
 *   limit; concurrent requests share one wait, so they do not each add a
 *   listener to the channel.
 * - Supports concurrent requests.
 */
export class RpcClient {
  private readonly channel: Channel;
  private readonly defaultTimeoutMs: number;
  private readonly backpressureTimeoutMs: number;
  private readonly pending = new Map<string, PendingRequest>();
  private consumerTag?: string;
  private drain?: Promise<void>;

  constructor(
    channel: Channel,
    timeoutMs: number = 5000,
    backpressureTimeoutMs: number = DEFAULT_BACKPRESSURE_TIMEOUT_MS,
  ) {
    this.channel = channel;
    this.defaultTimeoutMs = timeoutMs;
    this.backpressureTimeoutMs = backpressureTimeoutMs;
  }

  /** Starts the reply consumer on the Direct Reply-To queue. */
  async start(): Promise<void> {
    const { consumerTag } = await this.channel.consume(
      REPLY_QUEUE,
      (message) => {
        if (message !== null) {
          this.handleReply(message);
        }
      },
      { noAck: true },
    );
    this.consumerTag = consumerTag;
  }

  /** Cancels the reply consumer. */
  async stop(): Promise<void> {
    if (this.consumerTag !== undefined) {
      await this.channel.cancel(this.consumerTag);
      this.consumerTag = undefined;
    }
  }

  /**
   * Sends an RPC request and resolves with the reply data or rejects on
   * timeout, backpressure, or server error.
   */
  async request<T = unknown>(
    exchange: string,
    routingKey: string,
    payload: unknown,
    options: RpcRequestOptions = {},
  ): Promise<T> {
    const correlationId = options.correlationId ?? newEventId();
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const startedAt = Date.now();

    // Serialize before waiting or registering: a payload that cannot be
    // serialized is a caller bug and must not leave a pending entry or timer.
    const body = Buffer.from(JSON.stringify(payload), 'utf8');

    // A full channel already has one shared drain wait. Do not pile another
    // message onto it: wait for that drain (bounded by this request's
    // deadline) before publishing, then re-check in case another waiter's
    // publish filled the channel again.
    while (this.drain !== undefined) {
      const waitMs = timeoutMs - (Date.now() - startedAt);
      if (waitMs <= 0) {
        throw new RpcTimeoutError(timeoutMs, correlationId);
      }
      await this.awaitDrain(this.drain, waitMs, timeoutMs, correlationId);
    }

    const remainingMs = Math.max(0, timeoutMs - (Date.now() - startedAt));
    const reply = this.registerPending<T>(correlationId, remainingMs, timeoutMs);
    // The caller receives `reply`; this handler only stops a rejection that
    // happens before the caller awaits it from being reported as unhandled.
    void reply.catch(() => undefined);

    try {
      const accepted = this.channel.publish(exchange, routingKey, body, {
        replyTo: REPLY_QUEUE,
        correlationId,
        contentType: 'application/json',
        persistent: false,
      });
      if (!accepted) {
        // The message is already buffered. Future publishes wait for drain;
        // this request's reply is not delayed behind that wait.
        this.startDrainWait();
      }
    } catch (error) {
      this.rejectPending(
        correlationId,
        new RpcUnavailableError('RPC publish failed', { cause: error }),
      );
    }

    return reply;
  }

  private registerPending<T>(
    correlationId: string,
    delayMs: number,
    timeoutMs: number,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(correlationId);
        reject(new RpcTimeoutError(timeoutMs, correlationId));
      }, delayMs);

      this.pending.set(correlationId, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
    });
  }

  /**
   * Rejects one pending request and clears its timer. Safe to call after the
   * reply consumer or the timeout already settled it.
   */
  private rejectPending(correlationId: string, error: Error): void {
    const pending = this.pending.get(correlationId);
    if (pending === undefined) return;

    this.pending.delete(correlationId);
    clearTimeout(pending.timer);
    pending.reject(error);
  }

  /**
   * Waits for a shared drain promise without exceeding this request's
   * deadline. A drain failure (backpressure timeout or channel close) keeps
   * its own typed error.
   */
  private async awaitDrain(
    drain: Promise<void>,
    waitMs: number,
    timeoutMs: number,
    correlationId: string,
  ): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        drain,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new RpcTimeoutError(timeoutMs, correlationId)),
            waitMs,
          );
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * One shared wait for the channel's write buffer to drain, so concurrent
   * requests do not each add a `drain` listener to a saturated channel.
   */
  private startDrainWait(): void {
    if (this.drain !== undefined) return;

    const wait = this.createDrainWait();
    this.drain = wait;
    const clear = (): void => {
      if (this.drain === wait) {
        this.drain = undefined;
      }
    };
    // Both handlers settle the derived promise; `wait` itself is stored.
    void wait.then(clear, clear);
  }

  private createDrainWait(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout;

      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.channel.removeListener('drain', onDrain);
        this.channel.removeListener('close', onClose);
        if (error === undefined) {
          resolve();
        } else {
          reject(error);
        }
      };
      const onDrain = (): void => finish();
      const onClose = (): void =>
        finish(new RpcUnavailableError('RPC channel closed while draining'));

      timer = setTimeout(
        () => finish(new RpcBackpressureError(this.backpressureTimeoutMs)),
        this.backpressureTimeoutMs,
      );
      this.channel.once('drain', onDrain);
      this.channel.once('close', onClose);
    });
  }

  private handleReply(message: ConsumeMessage): void {
    const correlationId = message.properties.correlationId as
      | string
      | undefined;
    if (correlationId === undefined) return;

    const pending = this.pending.get(correlationId);
    if (pending === undefined) return;

    this.pending.delete(correlationId);
    clearTimeout(pending.timer);

    try {
      const text = message.content.toString('utf8');
      const reply = JSON.parse(text) as { error?: string; result?: unknown };

      if (reply.error !== undefined) {
        pending.reject(new Error(reply.error));
      } else {
        pending.resolve(reply.result);
      }
    } catch (error) {
      pending.reject(
        error instanceof Error
          ? error
          : new Error('Failed to parse RPC reply'),
      );
    }
  }
}
