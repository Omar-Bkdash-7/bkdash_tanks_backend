import {
  eventEnvelopeSchema,
  parseEventName,
  type EventEnvelope,
} from '@bkdash/contracts';
import type { RawSqlClient } from './client.js';
import type { OutboxWakeupSource } from './wakeup.js';

/**
 * The outbox worker (docs/design/16-libs.md "outbox"):
 *
 * - event-driven wakeups: an optional {@link OutboxWakeupSource} (Postgres
 *   LISTEN/NOTIFY in production) wakes the worker as soon as a transaction
 *   commits an outbox row; a safety poll still runs with exponential backoff
 *   from `pollIntervalMs` up to `maxPollIntervalMs` (default 1 s → 30 s) so a
 *   missed notification or direct SQL insert is eventually picked up,
 * - after a full batch it yields once and drains again immediately instead
 *   of sleeping through the poll/safety interval,
 * - claims due rows in one short `FOR UPDATE SKIP LOCKED` statement that
 *   advances `next_attempt_at` to a lease deadline, so no database row locks
 *   or transaction are held across broker round-trips,
 * - maps the raw snake_case result columns explicitly, publishes claimed rows
 *   with **confirm** in bounded parallel across aggregates (rows of the same
 *   aggregate confirm sequentially in `occurred_at` order), and marks each
 *   row published (or records the failure with backoff) in a lease-fenced
 *   update. A crash mid-publish leaves the row invisible until the lease
 *   expires; a duplicate from an expired lease is safe because consumers are
 *   idempotent,
 * - on failure increments `attempts` and sets `next_attempt_at` with a
 *   backoff of 5 s, 30 s, 5 min, 30 min, 2 h (configurable in tests),
 * - stops gracefully: `stop()` wakes any sleep, stops wakeups and waits for
 *   the in-flight drain.
 */

export interface OutboxPublisher {
  /** The `EventPublisher.publish` shape (`@bkdash/messaging`); await confirms. */
  publish(envelope: EventEnvelope): Promise<void>;
}

export const DEFAULT_POLL_INTERVAL_MS = 1_000;
export const DEFAULT_MAX_POLL_INTERVAL_MS = 30_000;
export const DEFAULT_BATCH_SIZE = 50;
/** Upper bound for one lease cycle (memory and lock-window guard). */
export const MAX_BATCH_SIZE = 200;
export const DEFAULT_CLAIM_LEASE_MS = 30_000;
export const DEFAULT_PUBLISH_CONCURRENCY = 8;
/** Upper bound on concurrent broker confirms per worker. */
export const MAX_PUBLISH_CONCURRENCY = 32;
export const DEFAULT_BACKOFF_DELAYS_MS: readonly number[] = [
  5_000, 30_000, 300_000, 1_800_000, 7_200_000,
];

export interface OutboxWorkerOptions {
  client: RawSqlClient;
  publisher: OutboxPublisher;
  /**
   * Rows per claim (1..MAX_BATCH_SIZE). Default 50. Full batches drain again
   * immediately instead of waiting for the next poll.
   */
  batchSize?: number;
  /**
   * Base poll cadence. Default 1 s. With a `wakeup` source this starts the
   * idle safety-poll backoff (doubles up to `maxPollIntervalMs`); without one
   * polling stays at this constant cadence.
   */
  pollIntervalMs?: number;
  /**
   * Safety-poll cap when a `wakeup` source is configured. Default 30 s; must
   * be >= `pollIntervalMs`.
   */
  maxPollIntervalMs?: number;
  /**
   * Optional event-driven wakeup source (Postgres LISTEN/NOTIFY in
   * production). The safety poll remains active as the fallback.
   */
  wakeup?: OutboxWakeupSource;
  /**
   * How long a claimed row stays invisible to other workers if this worker
   * dies before marking it published. Default 30 s.
   */
  claimLeaseMs?: number;
  /**
   * Maximum aggregate groups whose confirmations may be in flight at once
   * (1..MAX_PUBLISH_CONCURRENCY). Default 8. Rows of one aggregate always
   * publish in `occurred_at` order.
   */
  publishConcurrency?: number;
  /** Failure backoff ladder, indexed by the attempts that already failed. */
  backoffDelaysMs?: readonly number[];
  /** Unexpected failures (broken connection/query/listener) surface here. */
  onError?: (error: unknown) => void;
}

/** Raw snake_case columns of the due-rows claim (03-common-tables.md). */
interface OutboxRawRow {
  id: string;
  aggregate_type?: string;
  aggregate_id?: string;
  type: string;
  version: number | string;
  payload: unknown;
  headers: unknown;
  occurred_at: Date | string;
  attempts: number | string;
}

interface OutboxHeaderJson {
  correlationId?: string;
  causationId?: string;
  actor?: EventEnvelope['actor'];
}

/**
 * Claims due rows and pushes them out of the due window in one statement.
 * Row locks live only for this statement; confirms happen after it commits.
 * UPDATE ... RETURNING has no defined order, so callers sort by occurred_at.
 */
const CLAIM_DUE_SQL = `
WITH due AS (
  SELECT id
  FROM outbox_events
  WHERE published_at IS NULL
    AND (next_attempt_at IS NULL OR next_attempt_at <= now())
  ORDER BY occurred_at
  LIMIT $1
  FOR UPDATE SKIP LOCKED
)
UPDATE outbox_events AS claimed
SET next_attempt_at = $2::timestamptz
FROM due
WHERE claimed.id = due.id
RETURNING claimed.id, claimed.aggregate_type, claimed.aggregate_id,
          claimed.type, claimed.version, claimed.payload, claimed.headers,
          claimed.occurred_at, claimed.attempts
`.trim();

const MARK_PUBLISHED_SQL = `
UPDATE outbox_events
SET published_at = now(), last_error = NULL
WHERE id = $1::uuid
  AND published_at IS NULL
  AND next_attempt_at = $2::timestamptz
`.trim();

const RECORD_FAILURE_SQL = `
UPDATE outbox_events
SET attempts = attempts + 1, next_attempt_at = $2::timestamptz, last_error = $3
WHERE id = $1::uuid
  AND published_at IS NULL
  AND next_attempt_at = $4::timestamptz
`.trim();

function assertPositiveInteger(
  name: string,
  value: number,
  max?: number,
): void {
  const bounded =
    typeof max === 'number' && Number.isFinite(max)
      ? ` <= ${max}`
      : '';
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    (typeof max === 'number' && value > max)
  ) {
    throw new Error(
      `OutboxWorker: ${name} must be a positive integer${bounded} (got ${String(value)})`,
    );
  }
}

export class OutboxWorker {
  private readonly client: RawSqlClient;
  private readonly publisher: OutboxPublisher;
  private readonly batchSize: number;
  private readonly pollIntervalMs: number;
  private readonly maxPollIntervalMs: number;
  private readonly wakeup?: OutboxWakeupSource;
  private readonly claimLeaseMs: number;
  private readonly publishConcurrency: number;
  private readonly backoffDelaysMs: readonly number[];
  private readonly onError?: (error: unknown) => void;

  private running = false;
  private loop: Promise<void> | null = null;
  private inFlight: Promise<unknown> | null = null;
  private stopPromise: Promise<void> | null = null;
  private wakeSleep: (() => void) | null = null;
  private wakeRequested = false;
  private wakeupStarted = false;
  private consecutiveEmptyPolls = 0;
  private nextRetryAt: number | null = null;

  constructor(options: OutboxWorkerOptions) {
    const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    assertPositiveInteger('pollIntervalMs', pollIntervalMs);
    const wakeup = options.wakeup;
    const maxPollIntervalMs =
      options.maxPollIntervalMs ??
      (wakeup === undefined
        ? pollIntervalMs
        : Math.max(DEFAULT_MAX_POLL_INTERVAL_MS, pollIntervalMs));
    assertPositiveInteger('maxPollIntervalMs', maxPollIntervalMs);
    if (maxPollIntervalMs < pollIntervalMs) {
      throw new Error(
        `OutboxWorker: maxPollIntervalMs (${maxPollIntervalMs}) must be >= pollIntervalMs (${pollIntervalMs})`,
      );
    }

    const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
    assertPositiveInteger('batchSize', batchSize, MAX_BATCH_SIZE);
    const claimLeaseMs = options.claimLeaseMs ?? DEFAULT_CLAIM_LEASE_MS;
    assertPositiveInteger('claimLeaseMs', claimLeaseMs);
    const publishConcurrency =
      options.publishConcurrency ?? DEFAULT_PUBLISH_CONCURRENCY;
    assertPositiveInteger(
      'publishConcurrency',
      publishConcurrency,
      MAX_PUBLISH_CONCURRENCY,
    );

    const backoffDelaysMs =
      options.backoffDelaysMs ?? DEFAULT_BACKOFF_DELAYS_MS;
    if (
      backoffDelaysMs.length === 0 ||
      backoffDelaysMs.some(
        (delay) =>
          typeof delay !== 'number' || !Number.isFinite(delay) || delay < 0,
      )
    ) {
      throw new Error(
        'OutboxWorker: backoffDelaysMs must be a non-empty list of non-negative finite numbers',
      );
    }

    this.client = options.client;
    this.publisher = options.publisher;
    this.batchSize = batchSize;
    this.pollIntervalMs = pollIntervalMs;
    this.maxPollIntervalMs = maxPollIntervalMs;
    this.wakeup = wakeup;
    this.claimLeaseMs = claimLeaseMs;
    this.publishConcurrency = publishConcurrency;
    this.backoffDelaysMs = backoffDelaysMs;
    this.onError = options.onError;
  }

  /** Starts the poll loop; the first drain runs immediately. Idempotent. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.consecutiveEmptyPolls = 0;
    this.wakeRequested = false;
    if (this.wakeup !== undefined) {
      this.wakeupStarted = true;
      try {
        this.wakeup.start(
          () => this.requestWake(),
          (error: unknown) => this.reportError(error),
        );
      } catch (error) {
        this.reportError(error);
        void this.stopWakeup();
      }
    }
    this.loop = this.runLoop();
  }

  /** Stops gracefully: no new drain starts, the in-flight one completes. */
  async stop(): Promise<void> {
    if (this.stopPromise !== null) return this.stopPromise;
    const finish = (async () => {
      this.running = false;
      this.wakeSleepNow();
      const wakeStop = this.stopWakeup();
      if (this.inFlight !== null) await this.inFlight;
      if (this.loop !== null) await this.loop;
      await wakeStop;
      this.loop = null;
      this.inFlight = null;
    })();
    this.stopPromise = finish;
    try {
      await finish;
    } finally {
      if (this.stopPromise === finish) this.stopPromise = null;
    }
  }

  /**
   * One claim/publish cycle: claim a batch with a short lease, publish rows
   * with confirm in bounded parallel across aggregates and mark each one
   * published (or record the failure with backoff). Returns the number of
   * rows claimed.
   */
  async drainOnce(): Promise<number> {
    this.nextRetryAt = null;
    const leaseUntil = new Date(Date.now() + this.claimLeaseMs);
    const rows = (await this.client.$queryRawUnsafe(
      CLAIM_DUE_SQL,
      this.batchSize,
      leaseUntil,
    )) as unknown as OutboxRawRow[];
    if (rows.length === 0) return 0;

    // Restore the oldest-first order the SQL ordering asked for.
    rows.sort(
      (left, right) => this.occurredAtMs(left) - this.occurredAtMs(right),
    );

    // Rows of one aggregate stay sequential to preserve causal order; distinct
    // aggregates confirm concurrently up to publishConcurrency.
    const groups = new Map<string, OutboxRawRow[]>();
    rows.forEach((row, index) => {
      const key =
        row.aggregate_id === undefined
          ? `__row_${index}`
          : `${String(row.aggregate_type ?? '')}:${String(row.aggregate_id)}`;
      const group = groups.get(key);
      if (group === undefined) {
        groups.set(key, [row]);
      } else {
        group.push(row);
      }
    });
    const groupedRows = [...groups.values()];
    let nextGroup = 0;

    const runners = Array.from(
      { length: Math.min(this.publishConcurrency, groupedRows.length) },
      async () => {
        for (;;) {
          const groupIndex = nextGroup;
          nextGroup += 1;
          if (groupIndex >= groupedRows.length) return;
          for (const row of groupedRows[groupIndex]) {
            await this.publishRow(row, leaseUntil);
          }
        }
      },
    );
    const settled = await Promise.allSettled(runners);
    const rejected = settled.find(
      (result): result is PromiseRejectedResult =>
        result.status === 'rejected',
    );
    if (rejected !== undefined) throw rejected.reason;
    return rows.length;
  }

  /**
   * Publishes one leased row and writes its fenced outcome. Never throws for
   * a publish/envelope failure; only an unmovable bookkeeping failure rejects.
   */
  private async publishRow(
    row: OutboxRawRow,
    leaseUntil: Date,
  ): Promise<void> {
    try {
      const envelope = this.toEnvelope(row);
      // Publish with confirm FIRST, mark SECOND — a crash between the two
      // is safe (the row publishes again after the lease; consumers dedupe).
      await this.publisher.publish(envelope);
      await this.client.$executeRawUnsafe(
        MARK_PUBLISHED_SQL,
        envelope.id,
        leaseUntil,
      );
    } catch (error) {
      const attempts = Number(row.attempts);
      const delayMs =
        this.backoffDelaysMs[
          Math.min(attempts, this.backoffDelaysMs.length - 1)
        ];
      const retryAtMs = Date.now() + delayMs;
      await this.client.$executeRawUnsafe(
        RECORD_FAILURE_SQL,
        String(row.id),
        // Host clock decides the next attempt; Postgres clock only
        // filters due rows (`next_attempt_at <= now()`).
        new Date(retryAtMs),
        error instanceof Error ? error.message : String(error),
        leaseUntil,
      );
      if (this.nextRetryAt === null || retryAtMs < this.nextRetryAt) {
        this.nextRetryAt = retryAtMs;
      }
    }
  }

  private async runLoop(): Promise<void> {
    while (this.running) {
      this.wakeRequested = false;
      const carriedRetryAt = this.nextRetryAt;
      let handled = 0;
      this.inFlight = this.drainOnce()
        .then((count) => {
          handled = count;
        })
        .catch((error: unknown) => {
          // The bulk of the drain is per-row failure bookkeeping; an error
          // here means the connection/claim/update query itself is broken.
          this.reportError(error);
        });
      await this.inFlight;
      if (!this.running) break;

      // A failed row's retry deadline can fall between two short safety polls.
      // Carry it forward until it is reached so backoff never sleeps past it.
      const nowMs = Date.now();
      if (carriedRetryAt !== null && carriedRetryAt > nowMs) {
        if (this.nextRetryAt === null || carriedRetryAt < this.nextRetryAt) {
          this.nextRetryAt = carriedRetryAt;
        }
      }

      if (this.wakeRequested) {
        // A notification arrived while publishing: check for new rows
        // immediately without waiting for the safety poll.
        this.consecutiveEmptyPolls = 0;
        await yieldToEventLoop();
        if (!this.running) break;
        continue;
      }
      if (handled > 0 && handled >= this.batchSize) {
        // A full batch means there may be more due rows: yield once to
        // timers/I/O, then claim the next batch without polling delay.
        this.consecutiveEmptyPolls = 0;
        await yieldToEventLoop();
        if (!this.running) break;
        continue;
      }

      if (handled > 0) {
        this.consecutiveEmptyPolls = 0;
      } else {
        this.consecutiveEmptyPolls = Math.min(
          this.consecutiveEmptyPolls + 1,
          30,
        );
      }
      let delayMs = this.pollDelayMs();
      if (this.nextRetryAt !== null) {
        // Failed rows retry at their backoff deadline; do not let an idle
        // safety poll sleep past it.
        delayMs = Math.min(delayMs, Math.max(0, this.nextRetryAt - Date.now()));
      }
      await this.sleep(delayMs);
    }
  }

  private pollDelayMs(): number {
    if (
      this.wakeup === undefined ||
      this.consecutiveEmptyPolls <= 1 ||
      this.maxPollIntervalMs <= this.pollIntervalMs
    ) {
      return this.pollIntervalMs;
    }
    const exponent = Math.min(this.consecutiveEmptyPolls - 1, 30);
    const delay = this.pollIntervalMs * 2 ** exponent;
    return Math.min(
      this.maxPollIntervalMs,
      Number.isFinite(delay) ? delay : this.maxPollIntervalMs,
    );
  }

  /** Sleeps until the next poll or wakeup; `stop()` interrupts it. */
  private sleep(ms: number): Promise<void> {
    if (!this.running) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.wakeSleep = null;
        resolve();
      }, ms);
      this.wakeSleep = () => {
        clearTimeout(timer);
        this.wakeSleep = null;
        resolve();
      };
    });
  }

  private requestWake(): void {
    if (!this.running) return;
    this.wakeRequested = true;
    this.consecutiveEmptyPolls = 0;
    this.wakeSleepNow();
  }

  private wakeSleepNow(): void {
    const wake = this.wakeSleep;
    this.wakeSleep = null;
    wake?.();
  }

  private async stopWakeup(): Promise<void> {
    if (!this.wakeupStarted || this.wakeup === undefined) return;
    this.wakeupStarted = false;
    try {
      await this.wakeup.stop();
    } catch (error) {
      this.reportError(error);
    }
  }

  private reportError(error: unknown): void {
    try {
      this.onError?.(error);
    } catch {
      // Reporting must never take down the worker loop.
    }
  }

  private occurredAtMs(row: OutboxRawRow): number {
    return row.occurred_at instanceof Date
      ? row.occurred_at.getTime()
      : new Date(String(row.occurred_at)).getTime();
  }

  /**
   * Maps the raw snake_case row to the validated envelope. `producer` is the
   * first segment of `type` (the envelope contract of 12-events.md).
   */
  private toEnvelope(row: OutboxRawRow): EventEnvelope {
    const headers = (row.headers ?? {}) as OutboxHeaderJson;
    return eventEnvelopeSchema.parse({
      id: String(row.id),
      type: String(row.type),
      version: Number(row.version),
      occurredAt: new Date(this.occurredAtMs(row)).toISOString(),
      producer: parseEventName(String(row.type))?.producer ?? '',
      correlationId: String(headers.correlationId ?? ''),
      causationId:
        headers.causationId === undefined
          ? undefined
          : String(headers.causationId),
      actor: headers.actor ?? {},
      data: (row.payload ?? {}) as Record<string, unknown>,
    });
  }
}

function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}
