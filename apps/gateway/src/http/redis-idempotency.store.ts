import { Redis } from 'ioredis';
import type { OnApplicationShutdown } from '@nestjs/common';
import type {
  IdempotencyReplayRecord,
  IdempotencyReplayStore,
} from './idempotency-store.js';

/**
 * The Redis-backed replay store of the gateway (P0.1 / ADR-088).
 *
 * A Redis HASH per key:
 *
 * ```
 * idem:<sha256(user:path)[0..32]>:<Idempotency-Key>
 *   hash   sha256(method, path, body)   (same canonical function as the table)
 *   status IN_PROGRESS | COMPLETED
 *   code   the real HTTP status of the first answer
 *   body   the JSON text of the first answer
 * ```
 *
 * The claim and the two guarded updates are single Lua scripts: the EXISTS +
 * HSET + PEXPIRE claim is atomic, and complete/discard only touch a row whose
 * hash still matches and whose status is still IN_PROGRESS. TTL belongs to the
 * Redis key, so no separate sweep is needed; the 24-hour window is the same as
 * the `idempotency_keys` table's.
 */
export class RedisIdempotencyStore
  implements IdempotencyReplayStore, OnApplicationShutdown
{
  private readonly redis: Redis;

  constructor(options: { url: string }) {
    this.redis = new Redis(options.url, {
      // The guard is on the write path of every mutation; a dead Redis must
      // not hang the request behind endless retries.
      maxRetriesPerRequest: 2,
      connectTimeout: 5_000,
      // A command fired before the handshake must reject, not queue: the
      // interceptor turns the error into a 503 instead of waiting forever.
      enableOfflineQueue: false,
    });
  }

  /** Closes the connection (app shutdown). */
  close(): void {
    this.redis.disconnect();
  }

  onApplicationShutdown(): void {
    this.redis.disconnect();
  }

  /** Resolves once the connection is established (boot probe / int specs). */
  whenReady(): Promise<void> {
    if (this.redis.status === 'ready') {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const cleanup = (): void => {
        this.redis.off('ready', onReady);
        this.redis.off('error', onError);
      };
      const onReady = (): void => {
        cleanup();
        resolve();
      };
      const onError = (error: Error): void => {
        cleanup();
        reject(error);
      };
      this.redis.once('ready', onReady);
      this.redis.once('error', onError);
    });
  }

  async claim(
    key: string,
    requestHash: string,
    ttlMs: number,
  ): Promise<boolean> {
    await this.whenReady();
    const owned = await this.redis.eval(
      CLAIM_SCRIPT,
      1,
      key,
      requestHash,
      String(ttlMs),
    );
    return Number(owned) === 1;
  }

  async read(key: string): Promise<IdempotencyReplayRecord | null> {
    await this.whenReady();
    const [hash, status, code, body] = await this.redis.hmget(
      key,
      'hash',
      'status',
      'code',
      'body',
    );
    if (hash === null) return null;
    return {
      requestHash: hash,
      status: status === 'COMPLETED' ? 'COMPLETED' : 'IN_PROGRESS',
      responseCode: code === null ? null : Number(code),
      responseBody: body,
    };
  }

  async complete(
    key: string,
    requestHash: string,
    responseCode: number,
    responseBody: string,
  ): Promise<boolean> {
    await this.whenReady();
    const updated = await this.redis.eval(
      COMPLETE_SCRIPT,
      1,
      key,
      requestHash,
      String(responseCode),
      responseBody,
    );
    return Number(updated) === 1;
  }

  async discard(key: string, requestHash: string): Promise<void> {
    await this.whenReady();
    await this.redis.eval(DISCARD_SCRIPT, 1, key, requestHash);
  }
}

/**
 * Claim: create the IN_PROGRESS hash ONLY when no key is live. EXISTS and the
 * write are one script, so two concurrent claims cannot both win.
 */
const CLAIM_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 1 then
  return 0
end
redis.call('HSET', KEYS[1], 'hash', ARGV[1], 'status', 'IN_PROGRESS')
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return 1
`;

/**
 * Complete: only the owner of the same hash may turn IN_PROGRESS into
 * COMPLETED. HSET keeps the key's TTL, so the 24-hour window starts at the
 * claim, not at the completion.
 */
const COMPLETE_SCRIPT = `
local hash = redis.call('HGET', KEYS[1], 'hash')
if (not hash) or hash ~= ARGV[1] then
  return 0
end
if redis.call('HGET', KEYS[1], 'status') ~= 'IN_PROGRESS' then
  return 0
end
redis.call('HSET', KEYS[1], 'status', 'COMPLETED', 'code', ARGV[2], 'body', ARGV[3])
return 1
`;

/**
 * Discard: a non-2xx answer, or a thrown handler, releases the key so the
 * client may retry. The hash/status checks keep a completed answer
 * irreversible and stop an expired owner from deleting a newer claim.
 */
const DISCARD_SCRIPT = `
local hash = redis.call('HGET', KEYS[1], 'hash')
if (not hash) or hash ~= ARGV[1] then
  return 0
end
if redis.call('HGET', KEYS[1], 'status') ~= 'IN_PROGRESS' then
  return 0
end
return redis.call('DEL', KEYS[1])
`;
