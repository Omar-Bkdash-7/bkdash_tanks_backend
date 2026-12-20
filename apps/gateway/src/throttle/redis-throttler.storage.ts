import type { Redis } from 'ioredis';
import type { OnApplicationShutdown } from '@nestjs/common';
import type { ThrottlerStorage } from '@nestjs/throttler';
import {
  resolveGatewayRedis,
  waitForRedisReady,
  type GatewayRedisConnection,
} from '../redis/gateway-redis.client.js';

/** The record shape the v6 storage contract returns (seconds for the times). */
type ThrottlerStorageRecord = Awaited<
  ReturnType<ThrottlerStorage['increment']>
>;

/**
 * Type declarations for the custom command defined in the constructor
 * (custom Lua commands get no generated typing friends — same pattern as
 * auth's RedisOtpStore).
 */
declare module 'ioredis' {
  interface RedisCommander {
    gatewayThrottleHit(key: string, ttlMs: string): Promise<[number, number]>;
  }
}

/**
 * ONE atomic script per request: INCR the window counter, arm the window
 * TTL on its first hit and report the remaining PTTL.
 *
 * Atomicity is not a nicety here: INCR and PEXPIRE as two commands could
 * die between them and leave an IMMORTAL counter (a key without TTL counts
 * forever and bricks that IP/user). The defensive PTTL re-arm below also
 * recovers a key whose expiry a manual mutation removed — the same
 * defensive pattern auth's OTP store uses (treat PTTL<0 as the full window
 * instead of blocking forever).
 */
const HIT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local pttl = redis.call('PTTL', KEYS[1])
if pttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  pttl = tonumber(ARGV[1])
end
return {count, pttl}
`;

/**
 * The shared Redis store of the gateway throttler (docs/tasks/m1.md M1.8:
 * "`@nestjs/throttler` with a shared Redis store ... or a small
 * `ThrottlerStorage` with INCR and PEXPIRE"). `@nest-lab/
 * throttler-storage-redis` pins `@nestjs/core ^11` (it does NOT list Nest
 * 12), so this is the small custom store the task names — with the keys the
 * DESIGN fixes: `rl:{scope}:{key}` (docs/design/04-auth.md Redis keys),
 * where the guard's key builder (throttler.setup.ts) emits exactly that.
 *
 * Fixed-window semantics: the counter IS the window (a key born at the
 * first hit dies `ttl` later and the next hit starts a fresh window). The
 * record's `isBlocked` is the store's OWN decision (`totalHits > limit`),
 * which is the contract v6's guard consumes — blocking is not re-derived in
 * the guard. `blockDuration` is deliberately ignored: the window IS the
 * block period; no extra ban beyond it.
 *
 * TTL unit: `@nestjs/throttler` v6 hands milliseconds — PEXPIRE's unit too.
 * The record's `timeToExpire`/`timeToBlockExpire` are SECONDS (the
 * `X-RateLimit-Reset` / `Retry-After` headers the guard renders).
 */
export class RedisThrottlerStorage
  implements ThrottlerStorage, OnApplicationShutdown
{
  private readonly redis: Redis;
  private readonly ownsClient: boolean;

  constructor(options: GatewayRedisConnection) {
    const resolved = resolveGatewayRedis(options);
    this.redis = resolved.redis;
    this.ownsClient = resolved.owned;
    this.redis.defineCommand('gatewayThrottleHit', {
      numberOfKeys: 1,
      lua: HIT_SCRIPT,
    });
  }

  /** Closes the connection (only when this store owns it). */
  async close(): Promise<void> {
    if (this.ownsClient) {
      this.redis.disconnect();
    }
  }

  /** Nest shutdown hook (the instance is a registered provider). */
  onApplicationShutdown(): void {
    if (this.ownsClient) {
      this.redis.disconnect();
    }
  }

  /**
   * Resolves once the connection is established (docs/tasks/m1.md M1.8
   * boot probe): with the offline queue DISABLED a command fired before
   * the handshake completes rejects immediately — so a boot path that
   * wants a wrong URL to fail fast awaits this, and so do the int-specs.
   */
  whenReady(): Promise<void> {
    return waitForRedisReady(this.redis);
  }

  async increment(
    key: string,
    ttl: number,
    limit: number,
    _blockDuration: number,
    _throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    // Cold-start: a request through the guard may arrive while the client
    // is still connecting (offline queue disabled — a dead Redis must
    // never hang it); wait for the handshake instead of 500ing it.
    await this.whenReady();
    const [count, pttl] = await this.redis.gatewayThrottleHit(
      key,
      String(ttl),
    );
    const totalHits = Number(count);
    const timeToExpire = Math.max(1, Math.ceil(Number(pttl) / 1000));
    const isBlocked = totalHits > limit;
    return {
      totalHits,
      timeToExpire,
      isBlocked,
      // Retry-After while blocked = the wait until the window rolls over —
      // the same value the fixed window resets by.
      timeToBlockExpire: isBlocked ? timeToExpire : 0,
    };
  }
}
