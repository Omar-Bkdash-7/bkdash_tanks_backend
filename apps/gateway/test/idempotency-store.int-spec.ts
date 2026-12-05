import { Redis } from 'ioredis';
import { startRedis, type StartedRedis } from '@bkdash/testing';
import { RedisIdempotencyStore } from '../src/http/redis-idempotency.store.js';
import { replayKey } from '../src/http/idempotency-store.js';

/**
 * P0.1 verification on real Redis: the scripts that make the replay guard
 * replica-proof. The HTTP behavior is in the interceptor unit spec; this spec
 * pins the storage rules the guard relies on:
 *
 * - ONE claim wins when several replicas race for the same key;
 * - complete/discard only touch the owner's hash and only IN_PROGRESS rows;
 * - the answer body round-trips verbatim (empty arrays included);
 * - the 24-hour TTL window is the key's TTL and expiry re-opens the key.
 */
describe('RedisIdempotencyStore (integration)', () => {
  let startedRedis: StartedRedis;
  let storeA: RedisIdempotencyStore;
  let storeB: RedisIdempotencyStore;
  let observer: Redis;

  const KEY = replayKey('user-1:/v1/orders', 'create-key-1');
  const HASH = 'a'.repeat(64);

  beforeAll(async () => {
    startedRedis = await startRedis({ password: 'gw-idempotency-int' });
    storeA = new RedisIdempotencyStore({ url: startedRedis.url });
    storeB = new RedisIdempotencyStore({ url: startedRedis.url });
    await Promise.all([storeA.whenReady(), storeB.whenReady()]);
    observer = new Redis(startedRedis.url);
  });

  afterAll(async () => {
    storeA.close();
    storeB.close();
    observer.disconnect();
    await startedRedis.stop();
  });

  it('claims once across two replicas and replays the stored answer', async () => {
    expect(await storeA.claim(KEY, HASH, 60_000)).toBe(true);
    // Replica B loses the race and sees the live IN_PROGRESS record.
    expect(await storeB.claim(KEY, HASH, 60_000)).toBe(false);
    expect(await storeB.read(KEY)).toMatchObject({
      requestHash: HASH,
      status: 'IN_PROGRESS',
      responseCode: null,
      responseBody: null,
    });

    const body = JSON.stringify({ created: true, lines: [] });
    expect(await storeA.complete(KEY, HASH, 201, body)).toBe(true);
    expect(await storeB.read(KEY)).toEqual({
      requestHash: HASH,
      status: 'COMPLETED',
      responseCode: 201,
      responseBody: body,
    });

    // A completed answer is irreversible: another completion or a discard
    // does not rewrite/delete it.
    expect(await storeB.complete(KEY, HASH, 500, '{}')).toBe(false);
    await storeB.discard(KEY, HASH);
    expect(await storeA.read(KEY)).toMatchObject({
      status: 'COMPLETED',
      responseCode: 201,
    });
  });

  it('does not let a different request hash complete or discard the claim', async () => {
    const key = replayKey('user-1:/v1/items', 'create-key-2');
    expect(await storeA.claim(key, HASH, 60_000)).toBe(true);
    expect(await storeA.complete(key, 'b'.repeat(64), 201, '{}')).toBe(false);
    await storeA.discard(key, 'b'.repeat(64));
    expect(await storeA.read(key)).toMatchObject({ status: 'IN_PROGRESS' });

    await storeA.discard(key, HASH);
    expect(await storeA.read(key)).toBeNull();
  });

  it('lets exactly one of many concurrent claims win', async () => {
    const key = replayKey('user-1:/v1/concurrent', 'create-key-3');
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        (index % 2 === 0 ? storeA : storeB).claim(key, HASH, 60_000),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('expires the claim with its TTL, then allows a new owner', async () => {
    const key = replayKey('user-1:/v1/expiring', 'create-key-4');
    expect(await storeA.claim(key, HASH, 80)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(await storeA.read(key)).toBeNull();
    expect(await storeB.claim(key, HASH, 60_000)).toBe(true);
    await storeA.discard(key, HASH);
  });

  it('stores an empty-array body verbatim', async () => {
    const key = replayKey('user-1:/v1/empty', 'create-key-5');
    expect(await storeA.claim(key, HASH, 60_000)).toBe(true);
    expect(await storeA.complete(key, HASH, 201, '[]')).toBe(true);
    expect((await storeA.read(key))?.responseBody).toBe('[]');
    await storeA.discard(key, HASH);
  });

  it('hashes the scope into the Redis key so user ids are not copied', async () => {
    const first = replayKey('user-1:/v1/orders', 'k');
    const second = replayKey('user-2:/v1/orders', 'k');
    expect(first).not.toBe(second);
    expect(first).toMatch(/^idem:[0-9a-f]{32}:k$/);
    expect(first).not.toContain('user-1');
  });
});
