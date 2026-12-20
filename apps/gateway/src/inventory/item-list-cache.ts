import type { Redis } from 'ioredis';
import type { OnApplicationShutdown } from '@nestjs/common';
import type { Logger as PinoLogger } from 'pino';
import {
  resolveGatewayRedis,
  type GatewayRedisConnection,
} from '../redis/gateway-redis.client.js';

/**
 * The short cache in front of `GET /v1/items` (M2.11: "a short cache for the
 * item list"). The catalogue is read on almost every screen and changes
 * rarely, so a few seconds of caching remove a burst of identical list RPCs.
 *
 * The production implementation lives on the gateway's shared Redis
 * connection so every replica sees the same entries and the same
 * invalidation: a version key (`items:list:version`) is incremented by every
 * write route, and entries are read/written under the current version. One
 * replica's write therefore hides the list from ALL replicas at once, not
 * only from the replica that handled the write. Old entries die on their own
 * after the TTL.
 *
 * The cache is not a source of truth: reads fail open to a miss, and a failed
 * invalidation is logged and does not fail the write (the worst case is the
 * same short TTL of staleness). The in-memory implementation serves the e2e
 * suites that boot without Redis.
 */
export const ITEM_LIST_CACHE_TTL_SECONDS = 5;

export interface ItemListCachePort {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  clear(): Promise<void>;
}

const VERSION_KEY = 'items:list:version';

/** Reads the entry for the current version in one round trip. */
const GET_SCRIPT = `
local version = redis.call('GET', KEYS[1]) or '0'
return redis.call('GET', KEYS[1] .. ':' .. version .. ':' .. ARGV[1])
`;

/** Writes the entry under the current version with a millisecond TTL. */
const SET_SCRIPT = `
local version = redis.call('GET', KEYS[1]) or '0'
redis.call('SET', KEYS[1] .. ':' .. version .. ':' .. ARGV[1], ARGV[2], 'PX', ARGV[3])
return 1
`;

/** The shared-Redis list cache used by every production gateway replica. */
export class RedisItemListCache
  implements ItemListCachePort, OnApplicationShutdown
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

  async get(key: string): Promise<string | null> {
    try {
      const value = await this.redis.eval(GET_SCRIPT, 1, VERSION_KEY, key);
      return typeof value === 'string' ? value : null;
    } catch (error) {
      this.logger?.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'gateway.item_list_cache.read_failed',
      );
      return null;
    }
  }

  async set(key: string, value: string): Promise<void> {
    try {
      await this.redis.eval(
        SET_SCRIPT,
        1,
        VERSION_KEY,
        key,
        value,
        String(ITEM_LIST_CACHE_TTL_SECONDS * 1_000),
      );
    } catch (error) {
      this.logger?.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'gateway.item_list_cache.write_failed',
      );
    }
  }

  async clear(): Promise<void> {
    try {
      await this.redis.incr(VERSION_KEY);
    } catch (error) {
      this.logger?.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'gateway.item_list_cache.invalidate_failed',
      );
    }
  }

  /** Nest shutdown hook (only when this cache owns the connection). */
  onApplicationShutdown(): void {
    if (this.ownsClient) {
      this.redis.disconnect();
    }
  }
}

/**
 * The cache of a host without Redis (the e2e suites and a bare local boot):
 * same port, same expiry, one process's memory. Not a production fallback —
 * `AppModule` requires Redis there.
 */
export class MemoryItemListCache implements ItemListCachePort {
  private readonly entries = new Map<
    string,
    { expiresAt: number; value: string }
  >();

  async get(key: string): Promise<string | null> {
    const entry = this.entries.get(key);
    if (entry === undefined) return null;
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return null;
    }
    return entry.value;
  }

  async set(key: string, value: string): Promise<void> {
    this.entries.set(key, {
      expiresAt: Date.now() + ITEM_LIST_CACHE_TTL_SECONDS * 1_000,
      value,
    });
  }

  async clear(): Promise<void> {
    this.entries.clear();
  }
}
