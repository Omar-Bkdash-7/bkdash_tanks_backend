import { describe, expect, it, vi } from 'vitest';
import type { EventEnvelope } from '@bkdash/contracts';
import type { RawSqlClient } from './client.js';
import {
  DEFAULT_CLAIM_LEASE_MS,
  MAX_BATCH_SIZE,
  MAX_PUBLISH_CONCURRENCY,
  OutboxWorker,
  type OutboxPublisher,
  type OutboxWorkerOptions,
} from './outbox.worker.js';
import type { OutboxWakeupSource } from './wakeup.js';

interface RowState {
  id: string;
  aggregate_type: string;
  aggregate_id: string;
  type: string;
  version: number;
  payload: Record<string, unknown>;
  headers: Record<string, unknown>;
  occurred_at: Date;
  attempts: number;
  next_attempt_at: number | null;
  published_at: number | null;
  last_error: string | null;
}

function asTime(value: unknown): number {
  return value instanceof Date
    ? value.getTime()
    : new Date(String(value)).getTime();
}

/** Raw-SQL client double over an in-memory outbox table. */
function makeFakeDb() {
  const rows: RowState[] = [];
  const claims: { query: string; values: unknown[] }[] = [];
  const updates: { query: string; values: unknown[] }[] = [];
  let now: number = Date.now();

  function claimDue(query: string, values: unknown[]): Array<Record<string, unknown>> {
    claims.push({ query, values });
    const batch = Number(values[0]);
    const leaseUntil = asTime(values[1]);
    const claimed = rows
      .filter((row) => row.published_at === null)
      .filter(
        (row) => row.next_attempt_at === null || row.next_attempt_at <= now,
      )
      .sort((a, b) => a.occurred_at.getTime() - b.occurred_at.getTime())
      .slice(0, batch);
    for (const row of claimed) {
      row.next_attempt_at = leaseUntil;
    }
    return claimed.map((row) => ({
      id: row.id,
      aggregate_type: row.aggregate_type,
      aggregate_id: row.aggregate_id,
      type: row.type,
      version: row.version,
      payload: structuredClone(row.payload),
      headers: structuredClone(row.headers),
      occurred_at: row.occurred_at,
      attempts: row.attempts,
    }));
  }

  function applyUpdate(query: string, values: unknown[]): number {
    updates.push({ query, values });
    const row = rows.find((candidate) => candidate.id === String(values[0]));
    if (row === undefined) return 0;
    if (query.includes('published_at = now()')) {
      if (row.published_at !== null) return 0;
      if (
        query.includes('next_attempt_at = $2') &&
        row.next_attempt_at !== asTime(values[1])
      ) {
        return 0;
      }
      row.published_at = now;
      row.last_error = null;
      return 1;
    }
    if (row.published_at !== null) return 0;
    if (
      query.includes('next_attempt_at = $4') &&
      row.next_attempt_at !== asTime(values[3])
    ) {
      return 0;
    }
    // Failure bookkeeping.
    row.attempts += 1;
    row.next_attempt_at = asTime(values[1]);
    row.last_error = String(values[2]);
    return 1;
  }

  const queryRawUnsafe = vi.fn(
    async (query: string, ...values: unknown[]) => {
      if (query.includes('WITH due AS')) {
        return claimDue(query, values);
      }
      return [];
    },
  );
  const executeRawUnsafe = vi.fn(async (query: string, ...values: unknown[]) =>
    applyUpdate(query, values),
  );
  const transaction = vi.fn(async () => {
    throw new Error('OutboxWorker must not hold a transaction across publishes');
  });
  const client = {
    $queryRawUnsafe: queryRawUnsafe,
    $executeRawUnsafe: executeRawUnsafe,
    $transaction: transaction,
  } as RawSqlClient & { $transaction: typeof transaction };

  return {
    rows,
    claims,
    updates,
    client,
    queryRawUnsafe,
    executeRawUnsafe,
    transaction,
    setNow: (t: number) => (now = t),
    advance: (ms: number) => (now += ms),
    getNow: () => now,
  };
}

function makePublisher(): {
  publisher: OutboxPublisher;
  published: EventEnvelope[];
  /** Mutate this to make the next N confirms fail on the broker. */
  refuser: { refusals: number };
} {
  const published: EventEnvelope[] = [];
  const refuser = { refusals: 0 };
  const publisher: OutboxPublisher = {
    publish: vi.fn(async (envelope: EventEnvelope) => {
      if (refuser.refusals > 0) {
        refuser.refusals -= 1;
        published.push(envelope); // publish executed; the confirm never comes
        throw new Error(`publish refused (${refuser.refusals + 1} left)`);
      }
      published.push(envelope);
    }),
  };
  return { publisher, published, refuser };
}

function rows(fixture: Partial<RowState> = {}): RowState {
  const id = fixture.id ?? '01a19104-8651-78a5-bbd6-dc8a35ffadb0';
  return {
    id,
    aggregate_type: 'Document',
    aggregate_id: id,
    type: 't.unit.event-created.v1',
    version: 1,
    payload: { amountBase: '7500000' },
    headers: { correlationId: 'corr-1', actor: { role: 'clerk' } },
    occurred_at: new Date(Date.parse('2026-11-02T09:00:00.000Z')),
    attempts: 0,
    next_attempt_at: null,
    published_at: null,
    last_error: null,
    ...fixture,
  };
}

function makeFakeWakeup(): {
  source: OutboxWakeupSource;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  fire: () => void;
  fail: (error: unknown) => void;
} {
  let onWake: (() => void) | undefined;
  let onError: ((error: unknown) => void) | undefined;
  const start = vi.fn(
    (wake: () => void, error?: (err: unknown) => void): void => {
      onWake = wake;
      onError = error;
    },
  );
  const stop = vi.fn(async (): Promise<void> => undefined);
  return {
    source: { start, stop },
    start,
    stop,
    fire: () => onWake?.(),
    fail: (error) => onError?.(error),
  };
}

function makeWorker(
  db: ReturnType<typeof makeFakeDb>,
  publisher: OutboxPublisher,
  overrides: Partial<OutboxWorkerOptions> = {},
): OutboxWorker {
  return new OutboxWorker({
    client: db.client,
    publisher,
    batchSize: 50,
    pollIntervalMs: 20,
    backoffDelaysMs: [5_000, 30_000, 300_000],
    ...overrides,
  });
}

describe('OutboxWorker.drainOnce', () => {
  it('claims due rows with SKIP LOCKED in one short statement, outside a transaction', async () => {
    const db = makeFakeDb();
    db.rows.push(rows());
    const worker = makeWorker(db, makePublisher().publisher);
    const before = Date.now();

    const handled = await worker.drainOnce();

    expect(handled).toBe(1);
    expect(db.transaction).not.toHaveBeenCalled();
    const [claim] = db.claims;
    expect(claim.query).toContain('WITH due AS');
    expect(claim.query).toContain('published_at IS NULL');
    expect(claim.query).toContain(
      '(next_attempt_at IS NULL OR next_attempt_at <= now())',
    );
    expect(claim.query).toContain('ORDER BY occurred_at');
    expect(claim.query).toContain('LIMIT $1');
    expect(claim.query).toContain('FOR UPDATE SKIP LOCKED');
    expect(claim.query).toContain('UPDATE outbox_events AS claimed');
    expect(claim.query).toContain('SET next_attempt_at = $2::timestamptz');
    expect(claim.query).toContain('RETURNING');
    expect(claim.values[0]).toBe(50); // small batch
    const leaseUntil = (claim.values[1] as Date).getTime();
    expect(leaseUntil).toBeGreaterThanOrEqual(before + DEFAULT_CLAIM_LEASE_MS);
  });

  it('rejects non-positive or fractional claim leases', () => {
    const db = makeFakeDb();
    const publisher = makePublisher().publisher;
    for (const claimLeaseMs of [0, -1, 1.5, Number.NaN]) {
      expect(() => makeWorker(db, publisher, { claimLeaseMs })).toThrow(
        /claimLeaseMs/,
      );
    }
  });

  it('validates batch size, poll cadence and publish concurrency bounds', () => {
    const db = makeFakeDb();
    const publisher = makePublisher().publisher;
    for (const batchSize of [0, -1, 1.5, Number.NaN, MAX_BATCH_SIZE + 1]) {
      expect(() => makeWorker(db, publisher, { batchSize })).toThrow(
        /batchSize/,
      );
    }
    for (const batchSize of [1, MAX_BATCH_SIZE]) {
      expect(() =>
        makeWorker(db, publisher, { batchSize }),
      ).not.toThrow();
    }
    for (const publishConcurrency of [
      0,
      1.5,
      Number.NaN,
      MAX_PUBLISH_CONCURRENCY + 1,
    ]) {
      expect(() =>
        makeWorker(db, publisher, { publishConcurrency }),
      ).toThrow(/publishConcurrency/);
    }
    for (const pollIntervalMs of [0, -1, 1.5, Number.NaN]) {
      expect(() => makeWorker(db, publisher, { pollIntervalMs })).toThrow(
        /pollIntervalMs/,
      );
    }
    expect(() =>
      makeWorker(db, publisher, {
        pollIntervalMs: 100,
        maxPollIntervalMs: 50,
      }),
    ).toThrow(/maxPollIntervalMs/);
  });

  it('publishes distinct aggregates concurrently up to publishConcurrency', async () => {
    const db = makeFakeDb();
    const base = Date.parse('2026-11-02T09:00:00.000Z');
    for (let i = 0; i < 5; i++) {
      db.rows.push(
        rows({
          id: `01a19104-8651-78a5-bbd6-dc8a35ffadb${i}`,
          occurred_at: new Date(base + i),
        }),
      );
    }
    let active = 0;
    let maxActive = 0;
    const publish = vi.fn(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
    });

    await makeWorker(db, { publish }, { publishConcurrency: 2 }).drainOnce();

    expect(publish).toHaveBeenCalledTimes(5);
    expect(maxActive).toBe(2);
    expect(active).toBe(0);
    expect(db.rows.every((row) => row.published_at !== null)).toBe(true);
  });

  it('keeps rows of one aggregate sequential in occurred_at order', async () => {
    const db = makeFakeDb();
    const base = Date.parse('2026-11-02T09:00:00.000Z');
    const aggregateId = '01a19104-8651-78a5-bbd6-dc8a35ffadb0';
    const ids = [
      `01a19104-8651-78a5-bbd6-dc8a35ffadb${1}`,
      `01a19104-8651-78a5-bbd6-dc8a35ffadb${2}`,
      `01a19104-8651-78a5-bbd6-dc8a35ffadb${3}`,
    ];
    // Inserted out of order: the claim sorts by occurred_at.
    db.rows.push(
      rows({
        id: ids[2],
        aggregate_id: aggregateId,
        occurred_at: new Date(base + 2_000),
      }),
      rows({
        id: ids[0],
        aggregate_id: aggregateId,
        occurred_at: new Date(base),
      }),
      rows({
        id: ids[1],
        aggregate_id: aggregateId,
        occurred_at: new Date(base + 1_000),
      }),
    );
    const started: string[] = [];
    const gates: Array<() => void> = [];
    const publish = vi.fn(async (envelope: EventEnvelope) => {
      started.push(envelope.id);
      if (started.length < 3) {
        await new Promise<void>((resolve) => gates.push(resolve));
      }
    });

    const draining = makeWorker(db, { publish }).drainOnce();
    await vi.waitFor(() => expect(started).toHaveLength(1));
    expect(started[0]).toBe(ids[0]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(started).toHaveLength(1); // the same aggregate waits for the confirm
    gates.shift()?.();
    await vi.waitFor(() => expect(started).toHaveLength(2));
    expect(started[1]).toBe(ids[1]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(started).toHaveLength(2);
    gates.shift()?.();
    await vi.waitFor(() => expect(started).toHaveLength(3));
    expect(started[2]).toBe(ids[2]);
    await draining;
    expect(db.rows.every((row) => row.published_at !== null)).toBe(true);
  });

  it('maps snake_case rows to envelopes', async () => {
    const db = makeFakeDb();
    db.rows.push(
      rows({
        type: 'tunit.event-created.v1',
        headers: {
          correlationId: 'corr-42',
          causationId: '01a19104-8651-78a5-bbd6-dc8a35ffadb8',
          actor: { role: 'clerk' },
        },
      }),
    );
    const { publisher, published } = makePublisher();
    await makeWorker(db, publisher).drainOnce();

    expect(published).toEqual([
      expect.objectContaining({
        id: db.rows[0].id,
        type: 'tunit.event-created.v1',
        version: 1,
        producer: 'tunit', // first segment of type
        correlationId: 'corr-42',
        causationId: '01a19104-8651-78a5-bbd6-dc8a35ffadb8',
        actor: { role: 'clerk' },
        data: { amountBase: '7500000' },
        occurredAt: '2026-11-02T09:00:00.000Z',
      } satisfies Partial<EventEnvelope>),
    ]);
  });

  it('publishes with confirm and only then marks the row published, with no lock held across the confirm', async () => {
    const db = makeFakeDb();
    db.rows.push(
      rows(),
      rows({ id: '01a19104-8651-78a5-bbd6-dc8a35ffadb1' }),
    );
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const publish = vi.fn(async () => {
      await gate;
    });
    const worker = makeWorker(db, { publish }, { claimLeaseMs: 60_000 });

    const draining = worker.drainOnce();
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
    expect(
      db.updates.some((update) => update.query.includes('published_at = now()')),
    ).toBe(false);
    // Both rows are leased (invisible to a competing worker) while confirms
    // are outstanding; no transaction or row lock is waiting on the broker.
    expect(db.transaction).not.toHaveBeenCalled();
    expect(db.rows[0].next_attempt_at).toBeGreaterThan(db.getNow() + 50_000);
    const competing = makePublisher();
    const peer = makeWorker(db, competing.publisher, { claimLeaseMs: 60_000 });
    expect(await peer.drainOnce()).toBe(0);
    expect(competing.publisher.publish).not.toHaveBeenCalled();

    release();
    await draining;

    expect(
      db.updates.filter((update) =>
        update.query.includes('published_at = now()'),
      ),
    ).toHaveLength(2);
    for (const row of db.rows) {
      expect(row.published_at).not.toBeNull();
      expect(row.last_error).toBeNull();
    }
  });

  it('records failed publishes with attempts + backoff and keeps the batch alive', async () => {
    const db = makeFakeDb();
    db.rows.push(
      rows(),
      rows({
        id: '01a19104-8651-78a5-bbd6-dc8a35ffadb1',
        attempts: 2,
      }),
    );
    const fake = makePublisher();
    fake.refuser.refusals = 1;
    const worker = makeWorker(db, fake.publisher);

    await worker.drainOnce();

    const failure = db.updates.find(
      (update) => !update.query.includes('published_at = now()'),
    );
    expect(failure).toBeDefined();
    expect(failure?.query).toContain('attempts = attempts + 1');
    expect(failure?.query).toContain('next_attempt_at = $2::timestamptz');
    expect(failure?.query).toContain('last_error = $3');
    expect(failure?.query).toContain('next_attempt_at = $4::timestamptz');

    const failed = db.rows[0];
    expect(failed.attempts).toBe(1);
    expect(failed.last_error).toBe('publish refused (1 left)');
    // attempt 1 → backoff step 0 (5 s) of the configured ladder
    const delay = failed.next_attempt_at! - Date.now();
    expect(delay).toBeGreaterThan(4_000);
    expect(delay).toBeLessThanOrEqual(5_000);

    // the peer row was still published
    expect(db.rows[1].published_at).not.toBeNull();
  });

  it('clamps the backoff ladder at its last entry', async () => {
    const db = makeFakeDb();
    db.rows.push(rows({ attempts: 99 })); // exhausted queue row
    const fake = makePublisher();
    fake.refuser.refusals = 1;
    await makeWorker(db, fake.publisher).drainOnce();

    const delay = db.rows[0].next_attempt_at! - Date.now();
    expect(delay).toBeGreaterThan(299_000 - 1_000);
    expect(delay).toBeLessThanOrEqual(300_000);
  });

  it('putting a malformed row through the failure path keeps the batch alive', async () => {
    const db = makeFakeDb();
    db.rows.push(
      rows({ type: 'garbage' }),
      rows({ id: '01a19104-8651-78a5-bbd6-dc8a35ffadb1' }),
    );
    const { publisher } = makePublisher();
    await makeWorker(db, publisher).drainOnce();

    const failure = db.updates.find(
      (update) => !update.query.includes('published_at = now()'),
    );
    expect(failure?.values[2]).toContain('type'); // the envelope schema complains
    expect(publisher.publish).toHaveBeenCalledTimes(1); // only the valid row
    expect(db.rows[0].attempts).toBe(1);
    expect(db.rows[0].published_at).toBeNull();
  });

  it('only drains rows whose next_attempt_at is due', async () => {
    const db = makeFakeDb();
    db.rows.push(
      rows(),
      rows({ id: '01a19104-8651-78a5-bbd6-dc8a35ffadb1' }),
    );
    // On the fake clock the second row waits 60 s.
    db.rows[1].next_attempt_at = db.getNow() + 60_000;
    const { publisher } = makePublisher();
    const worker = makeWorker(db, publisher);

    expect(await worker.drainOnce()).toBe(1); // only the due one
    db.advance(300_000); // backoff window elapsed on the fake clock
    db.rows[1].attempts = 1;
    expect(await worker.drainOnce()).toBe(1); // due after backoff, retries
    expect(publisher.publish).toHaveBeenCalledTimes(2);
  });

  it('drains in small batches, oldest first', async () => {
    const db = makeFakeDb();
    for (let i = 0; i < 7; i++) {
      db.rows.push(
        rows({
          id: `01a19104-8651-78a5-bbd6-dc8a35ffadb${i}`,
          occurred_at: new Date(
            Date.parse('2026-11-02T09:00:01.000Z') - i,
          ),
        }),
      );
    }
    const { publisher, published } = makePublisher();
    const worker = makeWorker(db, publisher, { batchSize: 3 });

    expect(await worker.drainOnce()).toBe(3);
    expect(await worker.drainOnce()).toBe(3);
    expect(await worker.drainOnce()).toBe(1);
    expect(await worker.drainOnce()).toBe(0);
    expect(published.map((envelope) => envelope.id)).toEqual(
      [...db.rows]
        .sort((a, b) => a.occurred_at.getTime() - b.occurred_at.getTime())
        .map((row) => row.id), // ascending occurred_at (oldest first) across batches
    );
  });

  it('reclaims a row after the claim lease expires and fences the stale completion', async () => {
    const db = makeFakeDb();
    db.rows.push(rows());
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    const publish = vi.fn(async () => {
      calls += 1;
      if (calls === 1) await gate;
    });
    const first = makeWorker(db, { publish }, { claimLeaseMs: 25 });
    const second = makeWorker(db, { publish }, { claimLeaseMs: 25 });

    const firstDrain = first.drainOnce();
    await vi.waitFor(() => expect(calls).toBe(1));
    expect(db.rows[0].published_at).toBeNull();
    const firstLease = db.rows[0].next_attempt_at!;

    // The first worker is stuck past its lease; the row becomes claimable.
    await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(firstLease));
    db.setNow(Date.now() + 1_000);
    expect(await second.drainOnce()).toBe(1);
    expect(calls).toBe(2);
    const publishedAt = db.rows[0].published_at;
    const secondLease = db.rows[0].next_attempt_at!;
    expect(publishedAt).not.toBeNull();
    expect(secondLease).not.toBe(firstLease);

    // The stale worker's late completion targets the old lease and is ignored.
    db.advance(500);
    releaseFirst();
    await firstDrain;
    expect(db.rows[0].published_at).toBe(publishedAt);
    expect(db.rows[0].next_attempt_at).toBe(secondLease);
  });
});

describe('OutboxWorker loop', () => {
  it('polls continuously until stop(), then drains no more', async () => {
    const db = makeFakeDb();
    const { publisher } = makePublisher();
    const worker = makeWorker(db, publisher, { pollIntervalMs: 20 });

    worker.start();
    await new Promise((resolve) => setTimeout(resolve, 80));
    await worker.stop();

    const inflightClaims = db.claims.length;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(db.claims.length).toBe(inflightClaims); // nothing new after stop
  });

  it('waits for the poll interval with one full-length timer', async () => {
    const db = makeFakeDb();
    const worker = makeWorker(db, makePublisher().publisher, {
      pollIntervalMs: 60_000,
    });
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    try {
      worker.start();
      await vi.waitFor(() =>
        expect(timeoutSpy).toHaveBeenCalledWith(expect.any(Function), 60_000),
      );
    } finally {
      await worker.stop();
      timeoutSpy.mockRestore();
    }
  });

  it('drains a full batch again immediately instead of waiting the poll interval', async () => {
    const db = makeFakeDb();
    for (let i = 0; i < 4; i++) {
      db.rows.push(
        rows({ id: `01a19104-8651-78a5-bbd6-dc8a35ffadb${i}` }),
      );
    }
    const { publisher } = makePublisher();
    const worker = makeWorker(db, publisher, {
      batchSize: 2,
      pollIntervalMs: 60_000,
    });

    worker.start();
    try {
      await vi.waitFor(() =>
        expect(db.rows.every((row) => row.published_at !== null)).toBe(true),
      );
      expect(db.claims).toHaveLength(3); // two full batches, then an empty probe
    } finally {
      await worker.stop();
    }
  });

  it('stop() is graceful: it waits for the in-flight drain', async () => {
    const db = makeFakeDb();
    db.rows.push(rows());
    // A publisher whose confirm the broker is slow to send.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const publisher: OutboxPublisher = {
      publish: vi.fn(async (envelope) => {
        await gate;
        // side effect: mark handled by the plain fake publisher path
        void envelope;
      }),
    };
    const worker = makeWorker(db, publisher);

    worker.start();
    await vi.waitFor(() => expect(publisher.publish).toHaveBeenCalled());
    const stopped = worker.stop();
    let settled = false;
    void stopped.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false); // still inside the unpublished drain
    release();
    await stopped;
    expect(settled).toBe(true);
  });

  it('surfaces broken connections through onError and keeps polling', async () => {
    const failing: RawSqlClient = {
      $queryRawUnsafe: vi.fn(async () => {
        throw new Error('connection dead');
      }),
      $executeRawUnsafe: vi.fn(async () => 1),
    };
    const onError = vi.fn();
    const worker = new OutboxWorker({
      client: failing,
      publisher: makePublisher().publisher,
      pollIntervalMs: 20,
      onError,
    });

    worker.start();
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
    await worker.stop();
    expect(String(onError.mock.calls[0][0])).toContain('connection dead');
  });

  it('wakes immediately on a wakeup source and stops the source on stop()', async () => {
    const db = makeFakeDb();
    const fakeWakeup = makeFakeWakeup();
    const worker = makeWorker(db, makePublisher().publisher, {
      wakeup: fakeWakeup.source,
      pollIntervalMs: 60_000,
      maxPollIntervalMs: 60_000,
    });

    worker.start();
    try {
      expect(fakeWakeup.start).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(db.claims).toHaveLength(1));
      db.rows.push(rows());
      fakeWakeup.fire();
      // The safety poll is 60 s away; only the notification can wake it now.
      await vi.waitFor(
        () => expect(db.rows[0].published_at).not.toBeNull(),
        { timeout: 500 },
      );
    } finally {
      await worker.stop();
    }
    expect(fakeWakeup.stop).toHaveBeenCalledTimes(1);
  });

  it('backs off the idle safety poll and resets it on a wakeup', async () => {
    vi.useFakeTimers();
    const db = makeFakeDb();
    const fakeWakeup = makeFakeWakeup();
    const worker = makeWorker(db, makePublisher().publisher, {
      wakeup: fakeWakeup.source,
      pollIntervalMs: 20,
      maxPollIntervalMs: 80,
    });
    try {
      worker.start();
      await vi.advanceTimersByTimeAsync(0); // t=0: immediate empty drain
      expect(db.claims).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(19);
      expect(db.claims).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1); // t=20: delay 20
      expect(db.claims).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(39);
      expect(db.claims).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1); // t=60: delay 40
      expect(db.claims).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(79);
      expect(db.claims).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1); // t=140: delay 80 (capped)
      expect(db.claims).toHaveLength(4);

      db.rows.push(rows());
      fakeWakeup.fire();
      await vi.advanceTimersByTimeAsync(0);
      expect(db.rows[0].published_at).not.toBeNull();
      const claimsAfterWork = db.claims.length;
      expect(claimsAfterWork).toBe(5);

      // Work resets the safety poll to its base interval (20 ms), not 80 ms.
      await vi.advanceTimersByTimeAsync(19);
      expect(db.claims).toHaveLength(5);
      await vi.advanceTimersByTimeAsync(1);
      expect(db.claims).toHaveLength(6);
    } finally {
      await worker.stop();
      vi.useRealTimers();
    }
  });

  it('wakes for a failed row retry before the safety poll', async () => {
    const db = makeFakeDb();
    db.rows.push(rows());
    // The fake DB's clock is frozen; keep it past every host-clock retry date.
    db.setNow(Date.now() + 60_000);
    const fake = makePublisher();
    fake.refuser.refusals = 1;
    const worker = makeWorker(db, fake.publisher, {
      wakeup: makeFakeWakeup().source,
      pollIntervalMs: 60_000,
      maxPollIntervalMs: 60_000,
      backoffDelaysMs: [30, 300],
    });

    worker.start();
    try {
      await vi.waitFor(() => expect(db.rows[0].attempts).toBe(1));
      await vi.waitFor(
        () => expect(db.rows[0].published_at).not.toBeNull(),
        { timeout: 1_000 },
      );
    } finally {
      await worker.stop();
    }
    expect(fake.publisher.publish).toHaveBeenCalledTimes(2);
  });

  it('keeps sleeping only until a failed row retry deadline while the safety poll backs off', async () => {
    vi.useFakeTimers();
    const db = makeFakeDb();
    const t0 = Date.now();
    // The row becomes due exactly when the failure schedules its retry (t+55).
    db.setNow(t0 + 54);
    db.rows.push(rows());
    const fake = makePublisher();
    fake.refuser.refusals = 1;
    const worker = makeWorker(db, fake.publisher, {
      wakeup: makeFakeWakeup().source,
      pollIntervalMs: 10,
      maxPollIntervalMs: 80,
      backoffDelaysMs: [55],
    });

    try {
      worker.start();
      await vi.advanceTimersByTimeAsync(0); // t=0: first drain fails
      expect(fake.publisher.publish).toHaveBeenCalledTimes(1);
      expect(db.rows[0].attempts).toBe(1);

      // Empty safety polls at t=10, 20 and 40 must not push the retry to t=80.
      await vi.advanceTimersByTimeAsync(54);
      expect(fake.publisher.publish).toHaveBeenCalledTimes(1);

      db.setNow(t0 + 55);
      await vi.advanceTimersByTimeAsync(1);
      expect(fake.publisher.publish).toHaveBeenCalledTimes(2);
      expect(db.rows[0].published_at).not.toBeNull();
    } finally {
      await worker.stop();
      vi.useRealTimers();
    }
  });

  it('reports a failing wakeup start and still polls', async () => {
    const db = makeFakeDb();
    const onError = vi.fn();
    const source: OutboxWakeupSource = {
      start: () => {
        throw new Error('listen unavailable');
      },
      stop: vi.fn(async () => undefined),
    };
    const worker = makeWorker(db, makePublisher().publisher, {
      wakeup: source,
      pollIntervalMs: 20,
      onError,
    });

    worker.start();
    try {
      await vi.waitFor(() => expect(onError).toHaveBeenCalled());
      expect(String(onError.mock.calls[0][0])).toContain('listen unavailable');
      await vi.waitFor(() => expect(db.claims.length).toBeGreaterThanOrEqual(1));
    } finally {
      await worker.stop();
    }
  });
});
