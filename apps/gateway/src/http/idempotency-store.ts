import { createHash } from 'node:crypto';
import type { IdempotencyStatusValue } from '@bkdash/idempotency';

/**
 * The gateway's replay store (P0.1 / ADR-088).
 *
 * The gateway has no database (docs/design/01-summary.md), so the HTTP replay
 * cache cannot use `idempotency_keys` directly. It uses the shared Redis the
 * gateway already requires for rate limiting and session revocation — the same
 * cross-replica guarantee, with a 24-hour TTL that matches the table's.
 *
 * The money documents keep their stronger, effect-atomic claim in the owning
 * service (`libs/idempotency` over the service's own database). This store is
 * the transport-level guard for every OTHER mutation: the one place that sees
 * all routes and can guarantee the second submit never reaches a service at
 * all. Both layers are deliberate; see ADR-088.
 */

/** One live replay record. `responseBody` is JSON text, stored verbatim. */
export interface IdempotencyReplayRecord {
  requestHash: string;
  status: IdempotencyStatusValue;
  responseCode: number | null;
  /** The JSON text of the response body, or null when the response was empty. */
  responseBody: string | null;
}

/** The storage contract shared by the Redis and in-process implementations. */
export interface IdempotencyReplayStore {
  /** Insert-first: true when this caller owns a fresh (or expired) key. */
  claim(key: string, requestHash: string, ttlMs: number): Promise<boolean>;
  /** The live record, or null when the key is absent or expired. */
  read(key: string): Promise<IdempotencyReplayRecord | null>;
  /** Complete an owned IN_PROGRESS record; false when it is no longer ours. */
  complete(
    key: string,
    requestHash: string,
    responseCode: number,
    responseBody: string,
  ): Promise<boolean>;
  /** Delete an owned IN_PROGRESS record; COMPLETED records are irreversible. */
  discard(key: string, requestHash: string): Promise<void>;
}

/** "Keys expire after 24 hours" (16-libs.md "HTTP idempotency"). */
export const IDEMPOTENCY_REPLAY_TTL_MS = 24 * 60 * 60 * 1_000;

/**
 * The Redis key of one (user, route, Idempotency-Key) tuple.
 *
 * The scope is hashed so a long user id + path stays short and no user id or
 * route text is copied into the shared cache. A fixed-length 32-hex prefix
 * plus the client key is unambiguous, so two scopes can never collide by
 * concatenation.
 */
export function replayKey(scope: string, key: string): string {
  const scopeHash = createHash('sha256').update(scope).digest('hex').slice(0, 32);
  return `idem:${scopeHash}:${key}`;
}

interface MemoryEntry {
  record: IdempotencyReplayRecord;
  expiresAt: number;
}

/**
 * The in-process store for tests and a brokerless local boot. Production
 * always takes the Redis path (AppModule.forRoot only reaches this class when
 * the host supplied test overrides): a per-replica map cannot make a retry
 * that lands on another replica replay, which is the whole point.
 */
export class MemoryIdempotencyStore implements IdempotencyReplayStore {
  private readonly entries = new Map<string, MemoryEntry>();

  async claim(
    key: string,
    requestHash: string,
    ttlMs: number,
  ): Promise<boolean> {
    const now = Date.now();
    const existing = this.entries.get(key);
    if (existing !== undefined && existing.expiresAt > now) {
      return false;
    }
    this.entries.set(key, {
      record: {
        requestHash,
        status: 'IN_PROGRESS',
        responseCode: null,
        responseBody: null,
      },
      expiresAt: now + ttlMs,
    });
    return true;
  }

  async read(key: string): Promise<IdempotencyReplayRecord | null> {
    const entry = this.entries.get(key);
    if (entry === undefined) return null;
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return null;
    }
    return { ...entry.record };
  }

  async complete(
    key: string,
    requestHash: string,
    responseCode: number,
    responseBody: string,
  ): Promise<boolean> {
    const entry = this.entries.get(key);
    if (
      entry === undefined ||
      entry.expiresAt <= Date.now() ||
      entry.record.requestHash !== requestHash ||
      entry.record.status !== 'IN_PROGRESS'
    ) {
      return false;
    }
    entry.record = {
      requestHash,
      status: 'COMPLETED',
      responseCode,
      responseBody,
    };
    return true;
  }

  async discard(key: string, requestHash: string): Promise<void> {
    const entry = this.entries.get(key);
    if (
      entry !== undefined &&
      entry.record.requestHash === requestHash &&
      entry.record.status === 'IN_PROGRESS'
    ) {
      this.entries.delete(key);
    }
  }
}
