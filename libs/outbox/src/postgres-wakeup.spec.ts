import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PostgresOutboxWakeup,
  type OutboxWakeupClient,
} from './postgres-wakeup.js';
import { OUTBOX_NOTIFY_CHANNEL } from './wakeup.js';

type Listener = (...args: unknown[]) => void;

/** Minimal event-emitting `pg.Client` double. */
function makeFakeClient() {
  const listeners = new Map<string, Listener[]>();
  const connect = vi.fn(async (): Promise<void> => undefined);
  const query = vi.fn(async (_sql: string): Promise<unknown> => undefined);
  const end = vi.fn(async (): Promise<void> => undefined);
  const emit = (event: string, ...args: unknown[]): void => {
    for (const listener of listeners.get(event) ?? []) {
      listener(...args);
    }
  };
  const client = {
    connect,
    query,
    end,
    on: (event: string, listener: Listener): unknown => {
      const eventListeners = listeners.get(event) ?? [];
      eventListeners.push(listener);
      listeners.set(event, eventListeners);
      return client;
    },
  } as unknown as OutboxWakeupClient;
  return { client, connect, query, end, emit };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('PostgresOutboxWakeup', () => {
  it('LISTENs on the outbox channel and wakes only for matching notifications', async () => {
    const fake = makeFakeClient();
    const wake = vi.fn();
    const onError = vi.fn();
    const source = new PostgresOutboxWakeup({
      url: 'postgres://bkdash@localhost/bkdash',
      clientFactory: () => fake.client,
    });

    source.start(wake, onError);
    source.start(wake, onError); // idempotent while listening
    expect(fake.connect).toHaveBeenCalledTimes(1);

    await vi.waitFor(() =>
      expect(fake.query).toHaveBeenCalledWith(
        `LISTEN ${OUTBOX_NOTIFY_CHANNEL}`,
      ),
    );
    // The initial catch-up wake covers rows committed before LISTEN.
    expect(wake).toHaveBeenCalledTimes(1);

    fake.emit('notification', { channel: 'some_other_channel', payload: '' });
    expect(wake).toHaveBeenCalledTimes(1);

    fake.emit('notification', { channel: OUTBOX_NOTIFY_CHANNEL, payload: '' });
    expect(wake).toHaveBeenCalledTimes(2);
    expect(onError).not.toHaveBeenCalled();

    await source.stop();
    await source.stop(); // idempotent
    expect(fake.end).toHaveBeenCalledTimes(1);
    fake.emit('notification', { channel: OUTBOX_NOTIFY_CHANNEL, payload: '' });
    expect(wake).toHaveBeenCalledTimes(2);
  });

  it('validates connection, channel and reconnect options', () => {
    expect(() => new PostgresOutboxWakeup({ url: '' })).toThrow(/url/);
    for (const channel of ['bad-name', 'UPPER', 'x;drop table']) {
      expect(
        () =>
          new PostgresOutboxWakeup({
            url: 'postgres://db/app',
            channel,
          }),
      ).toThrow(/channel/);
    }
    for (const reconnectDelayMs of [0, -1, 1.5, Number.NaN]) {
      expect(
        () =>
          new PostgresOutboxWakeup({
            url: 'postgres://db/app',
            reconnectDelayMs,
          }),
      ).toThrow(/reconnectDelayMs/);
    }
    expect(
      () =>
        new PostgresOutboxWakeup({
          url: 'postgres://db/app',
          reconnectDelayMs: 100,
          maxReconnectDelayMs: 50,
        }),
    ).toThrow(/maxReconnectDelayMs/);
    expect(
      () =>
        new PostgresOutboxWakeup({
          url: 'postgres://db/app',
          channel: 'custom_outbox_events',
        }),
    ).not.toThrow();
  });

  it('reconnects with exponential backoff and resets it after a successful LISTEN', async () => {
    vi.useFakeTimers();
    const clients: Array<ReturnType<typeof makeFakeClient>> = [];
    let failNextConnect: Error | null = null;
    const factory = vi.fn(() => {
      const fake = makeFakeClient();
      if (failNextConnect !== null) {
        const failure = failNextConnect;
        failNextConnect = null;
        fake.connect.mockRejectedValueOnce(failure);
      }
      clients.push(fake);
      return fake.client;
    });
    const wake = vi.fn();
    const onError = vi.fn();
    const source = new PostgresOutboxWakeup({
      url: 'postgres://db/app',
      reconnectDelayMs: 100,
      maxReconnectDelayMs: 300,
      clientFactory: factory,
    });

    source.start(wake, onError);
    await vi.advanceTimersByTimeAsync(0);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(clients[0].query).toHaveBeenCalledWith(
      `LISTEN ${OUTBOX_NOTIFY_CHANNEL}`,
    );
    expect(wake).toHaveBeenCalledTimes(1);

    // First disconnect: reconnect after the 100 ms base delay.
    clients[0].emit('error', new Error('socket lost'));
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'socket lost' }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(clients[0].end).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(99);
    expect(factory).toHaveBeenCalledTimes(1);

    // Second attempt fails before LISTEN: next delay doubles to 200 ms.
    failNextConnect = new Error('db restarting');
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(factory).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'db restarting' }),
    );
    await vi.advanceTimersByTimeAsync(199);
    expect(factory).toHaveBeenCalledTimes(2);

    // Third attempt succeeds and resets the reconnect delay to 100 ms.
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(factory).toHaveBeenCalledTimes(3);
    expect(wake).toHaveBeenCalledTimes(2);

    clients[2].emit('end');
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(99);
    expect(factory).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(factory).toHaveBeenCalledTimes(4);

    await source.stop();
  });

  it('reports a client factory failure and retries without throwing from start()', async () => {
    vi.useFakeTimers();
    const fake = makeFakeClient();
    let attempts = 0;
    const factory = vi.fn(() => {
      attempts += 1;
      if (attempts === 1) throw new Error('bad connection config');
      return fake.client;
    });
    const wake = vi.fn();
    const onError = vi.fn();
    const source = new PostgresOutboxWakeup({
      url: 'postgres://db/app',
      reconnectDelayMs: 20,
      maxReconnectDelayMs: 20,
      clientFactory: factory,
    });

    expect(() => source.start(wake, onError)).not.toThrow();
    expect(factory).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'bad connection config' }),
    );
    await vi.advanceTimersByTimeAsync(19);
    expect(factory).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(factory).toHaveBeenCalledTimes(2);
    expect(fake.query).toHaveBeenCalledWith(
      `LISTEN ${OUTBOX_NOTIFY_CHANNEL}`,
    );
    expect(wake).toHaveBeenCalledTimes(1);

    await source.stop();
  });

  it('stop() closes a client whose connect is still pending and skips LISTEN', async () => {
    const fake = makeFakeClient();
    let releaseConnect!: () => void;
    fake.connect.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseConnect = resolve;
        }),
    );
    const wake = vi.fn();
    const source = new PostgresOutboxWakeup({
      url: 'postgres://db/app',
      clientFactory: () => fake.client,
    });

    source.start(wake);
    expect(fake.connect).toHaveBeenCalledTimes(1);
    await source.stop();
    expect(fake.end).toHaveBeenCalled();
    releaseConnect();
    await new Promise((resolve) => setImmediate(resolve));
    expect(fake.query).not.toHaveBeenCalled();
    expect(wake).not.toHaveBeenCalled();
  });

  it('caps a hung client.end() during stop()', async () => {
    vi.useFakeTimers();
    const fake = makeFakeClient();
    const source = new PostgresOutboxWakeup({
      url: 'postgres://db/app',
      clientFactory: () => fake.client,
    });
    source.start(vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    fake.end.mockImplementationOnce(
      () => new Promise<void>(() => undefined),
    );

    let settled = false;
    const stopping = source.stop().then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(settled).toBe(true);
    expect(fake.end).toHaveBeenCalled();
  });
});
