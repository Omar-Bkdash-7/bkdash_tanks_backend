import type { Redis } from 'ioredis';
import type { OnApplicationShutdown } from '@nestjs/common';
import {
  revokedSidKey,
  revokedUserKey,
  type SessionRevocationStore,
} from './revocation.store.js';
import type { Logger as PinoLogger } from 'pino';
import {
  resolveGatewayRedis,
  waitForRedisReady,
  type GatewayRedisConnection,
} from '../redis/gateway-redis.client.js';

/**
 * The Redis-backed revocation store (docs/tasks/m1.md M1.8; docs/design/
 * 04-auth.md Redis keys): writes `revoked:sid:{sid}` (the design-verbatim
 * key) and `revoked:user:{userId}` with `SET … PX <ttl>`, and answers the
 * guard's question with ONE pipelined round-trip of two EXISTS.
 *
 * `isRevoked` FAILS OPEN on a Redis error (a log line, then `false`): the
 * revocation check is an AMPLIFIER of a revocation that already happened in
 * auth (the session rows are revoked there) — an outage must not turn it
 * into a full API outage. The throttler, by contrast, fails loudly (its
 * errors surface through the error envelope), because silently disabling
 * rate limiting is the attack it exists to stop.
 */
export class RedisRevocationStore
  implements SessionRevocationStore, OnApplicationShutdown
{
  private readonly redis: Redis;
  private readonly ownsClient: boolean;
  private readonly logger?: PinoLogger;

  constructor(options: GatewayRedisConnection, logger?: PinoLogger) {
    const resolved = resolveGatewayRedis(options, logger);
    this.redis = resolved.redis;
    this.ownsClient = resolved.owned;
    this.logger = options.logger ?? logger;
  }

  /** Closes the connection (only when this store owns it). */
  close(): void {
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
   * Resolves once the connection is established (boot probe): with the
   * offline queue DISABLED a command fired before the handshake completes
   * rejects immediately — a boot path that wants a wrong URL to fail fast
   * awaits this, and so do the int-specs.
   */
  whenReady(): Promise<void> {
    return waitForRedisReady(this.redis);
  }

  async revokeSid(sid: string, ttlMs: number): Promise<void> {
    await this.redis.set(revokedSidKey(sid), '1', 'PX', ttlMs);
    this.logger?.info(
      { ttlMs, sidHash: sid.slice(0, 8) },
      'gateway.revocation.sid_revoked',
    );
  }

  async revokeUser(userId: string, ttlMs: number): Promise<void> {
    await this.redis.set(revokedUserKey(userId), '1', 'PX', ttlMs);
    this.logger?.info(
      { ttlMs, userIdHash: userId.slice(0, 8) },
      'gateway.revocation.user_revoked',
    );
  }

  async isRevoked(sid: string, userId: string): Promise<boolean> {
    try {
      const results = await this.redis
        .pipeline([
          ['exists', revokedSidKey(sid)],
          ['exists', revokedUserKey(userId)],
        ])
        .exec();
      const sidExists = Number(results?.[0]?.[1] ?? 0);
      const userExists = Number(results?.[1]?.[1] ?? 0);
      return sidExists === 1 || userExists === 1;
    } catch (error) {
      // Fail open: the outage is logged, the request proceeds. The session
      // remains revoked in auth (the source of truth) — refreshes are
      // already dead there; only the current access token rides this gap.
      this.logger?.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'gateway.revocation.check_unavailable',
      );
      return false;
    }
  }
}
