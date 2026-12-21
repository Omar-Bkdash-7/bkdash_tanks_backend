import { Redis } from 'ioredis';
import type { Logger as PinoLogger } from 'pino';

/**
 * The Redis connection plumbing shared by the gateway's four non-blocking
 * stores (throttler, revocations, report cache, idempotency replay). None of
 * them issues a blocking command, so one connection per gateway replica is
 * enough: every request's commands ride the same socket (and ioredis
 * pipelines commands that are queued in the same tick).
 *
 * A store built from `url` creates and owns its own client — the standalone
 * construction the int-specs use. A store built from `client` shares the
 * caller's connection and MUST NOT close it: the owner (AppModule) does.
 */
export type GatewayRedisClient = Redis;

export type GatewayRedisConnection =
  | { client: Redis; url?: never; logger?: PinoLogger }
  | { url: string; client?: never; logger?: PinoLogger };

export interface ResolvedGatewayRedis {
  readonly redis: Redis;
  /** TRUE when this store created the client and must disconnect it. */
  readonly owned: boolean;
}

/**
 * Builds a gateway Redis client with the hot-path options: no offline queue
 * (a dead Redis must reject now, never hang requests behind reconnects), a
 * short connect timeout and a small retry budget. The error listener keeps
 * an unhandled `error` event from crashing the process.
 */
export function createGatewayRedisClient(
  url: string,
  logger?: PinoLogger,
): Redis {
  const redis = new Redis(url, {
    maxRetriesPerRequest: 2,
    connectTimeout: 5_000,
    enableOfflineQueue: false,
  });
  redis.on('error', (error: Error) => {
    logger?.warn({ err: error.message }, 'gateway.redis.connection_error');
  });
  return redis;
}

/** Resolves the shared client, or creates a dedicated one owned by the store. */
export function resolveGatewayRedis(
  options: GatewayRedisConnection,
  logger?: PinoLogger,
): ResolvedGatewayRedis {
  if (options.client !== undefined) {
    return { redis: options.client, owned: false };
  }
  return {
    redis: createGatewayRedisClient(options.url, options.logger ?? logger),
    owned: true,
  };
}

/**
 * Resolves once the connection is established (boot probe / cold start):
 * with the offline queue DISABLED a command fired before the handshake
 * completes rejects immediately, so the stores await this first.
 */
export function waitForRedisReady(redis: Redis): Promise<void> {
  if (redis.status === 'ready') {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      redis.off('ready', onReady);
      redis.off('error', onError);
    };
    const onReady = (): void => {
      cleanup();
      resolve();
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    redis.once('ready', onReady);
    redis.once('error', onError);
  });
}
