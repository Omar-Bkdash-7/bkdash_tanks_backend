import pg from 'pg';
import {
  OUTBOX_NOTIFY_CHANNEL,
  type OutboxWakeupSource,
} from './wakeup.js';

/** Minimal `pg.Client` surface used by {@link PostgresOutboxWakeup}. */
export interface OutboxWakeupClient {
  connect(): Promise<void>;
  query(sql: string): Promise<unknown>;
  end(): Promise<void>;
  on(event: 'notification', listener: (message: { channel: string }) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
}

export interface PostgresOutboxWakeupOptions {
  /** Postgres connection string for the service's own database. */
  url: string;
  /** NOTIFY channel to listen on. Defaults to the outbox channel. */
  channel?: string;
  /** First reconnect delay after a listener connection fails. Default 1 s. */
  reconnectDelayMs?: number;
  /** Reconnect delay cap (doubles from the first delay). Default 30 s. */
  maxReconnectDelayMs?: number;
  /** Test seam: builds the underlying client. Defaults to `new pg.Client`. */
  clientFactory?: (config: { connectionString: string }) => OutboxWakeupClient;
}

const DEFAULT_RECONNECT_DELAY_MS = 1_000;
const DEFAULT_MAX_RECONNECT_DELAY_MS = 30_000;
const CLOSE_CAP_MS = 1_000;
const CHANNEL_PATTERN = /^[a-z_][a-z0-9_]*$/;

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(
      `PostgresOutboxWakeup: ${name} must be a positive integer (got ${String(value)})`,
    );
  }
}

/**
 * Postgres LISTEN/NOTIFY wakeup source (audit 1.3).
 *
 * Opens one dedicated session connection and runs `LISTEN` on the outbox
 * channel. On any connection error/end it reports the failure and reconnects
 * with exponential backoff (reset after a successful LISTEN). Once listening
 * is active it invokes `onWake` once to drain rows committed while the
 * listener was down. `stop()` clears timers and ends the client with a short
 * cap so a dead socket cannot hang graceful shutdown.
 */
export class PostgresOutboxWakeup implements OutboxWakeupSource {
  private readonly url: string;
  private readonly channel: string;
  private readonly reconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly clientFactory: (config: {
    connectionString: string;
  }) => OutboxWakeupClient;

  private stopped = true;
  private generation = 0;
  private client: OutboxWakeupClient | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private nextReconnectDelayMs: number;
  private onWake?: () => void;
  private onError?: (error: unknown) => void;

  constructor(options: PostgresOutboxWakeupOptions) {
    if (options.url.length === 0) {
      throw new Error('PostgresOutboxWakeup: url must not be empty');
    }
    const channel = options.channel ?? OUTBOX_NOTIFY_CHANNEL;
    if (!CHANNEL_PATTERN.test(channel)) {
      throw new Error(
        `PostgresOutboxWakeup: invalid NOTIFY channel "${channel}"`,
      );
    }
    const reconnectDelayMs =
      options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
    const maxReconnectDelayMs =
      options.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_DELAY_MS;
    assertPositiveInteger('reconnectDelayMs', reconnectDelayMs);
    assertPositiveInteger('maxReconnectDelayMs', maxReconnectDelayMs);
    if (maxReconnectDelayMs < reconnectDelayMs) {
      throw new Error(
        'PostgresOutboxWakeup: maxReconnectDelayMs must be >= reconnectDelayMs',
      );
    }

    this.url = options.url;
    this.channel = channel;
    this.reconnectDelayMs = reconnectDelayMs;
    this.maxReconnectDelayMs = maxReconnectDelayMs;
    this.nextReconnectDelayMs = reconnectDelayMs;
    this.clientFactory =
      options.clientFactory ??
      ((config) => new pg.Client(config) as unknown as OutboxWakeupClient);
  }

  start(onWake: () => void, onError?: (error: unknown) => void): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.generation += 1;
    this.nextReconnectDelayMs = this.reconnectDelayMs;
    this.onWake = onWake;
    this.onError = onError;
    this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.generation += 1;
    this.onWake = undefined;
    this.onError = undefined;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const client = this.client;
    this.client = null;
    if (client !== null) {
      await this.closeClient(client);
    }
  }

  private connect(): void {
    if (this.stopped) return;
    const generation = this.generation;
    let client: OutboxWakeupClient;
    try {
      client = this.clientFactory({ connectionString: this.url });
    } catch (error) {
      this.reportError(error);
      this.scheduleReconnect(generation);
      return;
    }
    this.client = client;
    let settled = false;

    const handleDisconnect = (error?: unknown): void => {
      if (settled) return;
      settled = true;
      if (this.client === client) this.client = null;
      if (this.stopped || generation !== this.generation) return;
      if (error !== undefined) this.reportError(error);
      void this.closeClient(client);
      this.scheduleReconnect(generation);
    };

    try {
      client.on('notification', (message) => {
        if (
          this.stopped ||
          generation !== this.generation ||
          message.channel !== this.channel
        ) {
          return;
        }
        this.wake();
      });
      client.on('error', (error) => {
        handleDisconnect(error);
      });
      client.on('end', () => {
        handleDisconnect();
      });
    } catch (error) {
      handleDisconnect(error);
      return;
    }

    void (async () => {
      try {
        await client.connect();
        if (this.stopped || generation !== this.generation) {
          await this.closeClient(client);
          return;
        }
        await client.query(`LISTEN ${this.channel}`);
        if (this.stopped || generation !== this.generation) {
          await this.closeClient(client);
          return;
        }
        this.nextReconnectDelayMs = this.reconnectDelayMs;
        // Catch anything committed between the last drain and LISTEN.
        this.wake();
      } catch (error) {
        handleDisconnect(error);
      }
    })();
  }

  private wake(): void {
    try {
      this.onWake?.();
    } catch (error) {
      this.reportError(error);
    }
  }

  private reportError(error: unknown): void {
    try {
      this.onError?.(error);
    } catch {
      // A failing logger/reporter must not kill the listener loop.
    }
  }

  private scheduleReconnect(generation: number): void {
    if (this.stopped || generation !== this.generation) return;
    if (this.reconnectTimer !== null) return;
    const delay = this.nextReconnectDelayMs;
    this.nextReconnectDelayMs = Math.min(
      this.maxReconnectDelayMs,
      delay * 2,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped || generation !== this.generation) return;
      this.connect();
    }, delay);
  }

  private async closeClient(client: OutboxWakeupClient): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      let ending: Promise<void>;
      try {
        ending = Promise.resolve(client.end()).catch(() => undefined);
      } catch {
        ending = Promise.resolve();
      }
      await Promise.race([
        ending,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, CLOSE_CAP_MS);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
