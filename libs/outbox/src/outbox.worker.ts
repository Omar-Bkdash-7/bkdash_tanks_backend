import {
  eventEnvelopeSchema,
  parseEventName,
  type EventEnvelope,
} from '@bkdash/contracts';
import type { RawSqlClient } from './client.js';

/**
 * The outbox worker (docs/design/16-libs.md "outbox"):
 *
 * - polls every second (`pollIntervalMs`, configurable in tests); after a
 *   full batch it yields once and drains again immediately instead of
 *   sleeping through the poll interval,
 * - claims due rows in one short `FOR UPDATE SKIP LOCKED` statement that
 *   advances `next_attempt_at` to a lease deadline, so no database row locks
 *   or transaction are held across broker round-trips,
 * - maps the raw snake_case result columns explicitly, publishes each claimed
 *   row with **confirm**, and marks it published (or records the failure with
 *   backoff) in a lease-fenced update. A crash mid-publish leaves the row
 *   invisible until the lease expires; a duplicate from an expired lease is
 *   safe because consumers are idempotent,
 * - on failure increments `attempts` and sets `next_attempt_at` with a
 *   backoff of 5 s, 30 s, 5 min, 30 min, 2 h (configurable in tests),
 * - stops gracefully: `stop()` waits for the in-flight drain.
 */

export interface OutboxPublisher {
  /** The `EventPublisher.publish` shape (`@bkdash/messaging`); await confirms. */
  publish(envelope: EventEnvelope): Promise<void>;
}

export const DEFAULT_POLL_INTERVAL_MS = 1_000;
export const DEFAULT_BATCH_SIZE = 50;
export const DEFAULT_CLAIM_LEASE_MS = 30_000;
export const DEFAULT_BACKOFF_DELAYS_MS: readonly number[] = [
  5_000, 30_000, 300_000, 1_800_000, 7_200_000,
];

export interface OutboxWorkerOptions {
  client: RawSqlClient;
  publisher: OutboxPublisher;
  /** Rows per claim ("small batches"). Default 50. */
  batchSize?: number;
  /** Poll cadence after a short batch. Default 1 s; tests use a few milliseconds. */
  pollIntervalMs?: number;
  /**
   * How long a claimed row stays invisible to other workers if this worker
   * dies before marking it published. Default 30 s.
   */
  claimLeaseMs?: number;
  /** Failure backoff ladder, indexed by the attempts that already failed. */
  backoffDelaysMs?: readonly number[];
  /** Unexpected failures (broken connection/query) surface here. */
  onError?: (error: unknown) => void;
}

/** Raw snake_case columns of the due-rows claim (03-common-tables.md). */
interface OutboxRawRow {
  id: string;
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
RETURNING claimed.id, claimed.type, claimed.version, claimed.payload,
          claimed.headers, claimed.occurred_at, claimed.attempts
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

export class OutboxWorker {
  private readonly client: RawSqlClient;
  private readonly publisher: OutboxPublisher;
  private readonly batchSize: number;
  private readonly pollIntervalMs: number;
  private readonly claimLeaseMs: number;
  private readonly backoffDelaysMs: readonly number[];
  private readonly onError?: (error: unknown) => void;

  private running = false;
  private loop: Promise<void> | null = null;
  private inFlight: Promise<unknown> | null = null;
  private wakePoll: (() => void) | null = null;

  constructor(options: OutboxWorkerOptions) {
    if (
      options.claimLeaseMs !== undefined &&
      (!Number.isInteger(options.claimLeaseMs) || options.claimLeaseMs < 1)
    ) {
      throw new Error(
        `OutboxWorker: claimLeaseMs must be a positive integer (got ${String(options.claimLeaseMs)})`,
      );
    }
    this.client = options.client;
    this.publisher = options.publisher;
    this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.claimLeaseMs = options.claimLeaseMs ?? DEFAULT_CLAIM_LEASE_MS;
    this.backoffDelaysMs = options.backoffDelaysMs ?? DEFAULT_BACKOFF_DELAYS_MS;
    this.onError = options.onError;
  }

  /** Starts the poll loop; the first drain runs immediately. Idempotent. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.loop = (async () => {
      while (this.running) {
        let handled = 0;
        this.inFlight = this.drainOnce()
          .then((count) => {
            handled = count;
          })
          .catch((error: unknown) => {
            // The bulk of the drain is per-row failure bookkeeping; an error
            // here means the connection/claim query itself is broken.
            this.onError?.(error);
          });
        await this.inFlight;
        if (!this.running) break;
        if (handled > 0 && handled >= this.batchSize) {
          // A full batch means there may be more due rows: yield once to
          // timers/I/O, then claim the next batch without polling delay.
          await new Promise<void>((resolve) => setImmediate(resolve));
          continue;
        }
        await this.sleep(this.pollIntervalMs);
      }
    })();
  }

  /** Stops gracefully: no new drain starts, the in-flight one completes. */
  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.wakePoll?.();
    if (this.inFlight !== null) await this.inFlight;
    await this.loop;
  }

  /**
   * One claim/publish cycle: claim a batch with a short lease, publish each
   * row with confirm and mark it published (or record the failure with
   * backoff). Returns the number of rows claimed.
   */
  async drainOnce(): Promise<number> {
    const leaseUntil = new Date(Date.now() + this.claimLeaseMs);
    const rows = (await this.client.$queryRawUnsafe(
      CLAIM_DUE_SQL,
      this.batchSize,
      leaseUntil,
    )) as unknown as OutboxRawRow[];
    if (rows.length === 0) return 0;

    // Restore the oldest-first order the SQL ordering asked for.
    rows.sort(
      (left, right) =>
        this.occurredAtMs(left) - this.occurredAtMs(right),
    );

    for (const row of rows) {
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
        await this.client.$executeRawUnsafe(
          RECORD_FAILURE_SQL,
          String(row.id),
          // Host clock decides the next attempt; Postgres clock only
          // filters due rows (`next_attempt_at <= now()`).
          new Date(Date.now() + delayMs),
          error instanceof Error ? error.message : String(error),
          leaseUntil,
        );
      }
    }
    return rows.length;
  }

  /** Sleeps until the next poll, unless stop() wakes the worker first. */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.wakePoll = null;
        resolve();
      }, ms);
      this.wakePoll = () => {
        clearTimeout(timer);
        this.wakePoll = null;
        resolve();
      };
    });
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
        headers.causationId === undefined ? undefined : String(headers.causationId),
      actor: headers.actor ?? {},
      data: (row.payload ?? {}) as Record<string, unknown>,
    });
  }
}
