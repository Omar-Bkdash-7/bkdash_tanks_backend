import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startMinio, type StartedMinio } from '@bkdash/testing';
import {
  MinioItemImageStorage,
  type ItemImageStorage,
} from '../src/catalog/item-image.storage.js';

/** A real 1x1 PNG: enough bytes to pass through the real object store. */
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64',
);

/**
 * The MinIO adapter against a real S3-compatible server: bucket creation,
 * upload, presigned GET verification, private-by-default access and delete.
 * The unit spec mocks S3Client; this one proves the requests MinIO actually
 * accepts and returns.
 */
describe('MinioItemImageStorage against real MinIO (integration)', () => {
  let minio: StartedMinio;

  function storageFor(bucket: string): MinioItemImageStorage {
    return new MinioItemImageStorage({
      endpoint: minio.endpoint,
      publicEndpoint: minio.endpoint,
      accessKey: minio.accessKey,
      secretKey: minio.secretKey,
      bucket,
      urlTtlSeconds: 120,
    });
  }

  beforeAll(async () => {
    minio = await startMinio();
  }, 180_000);

  afterAll(async () => {
    await minio?.stop();
  });

  it('creates the private bucket, uploads an object and serves it only through a signed URL', async () => {
    const storage: ItemImageStorage = storageFor('bkdash-item-images');
    const key = 'items/real-png.png';

    await storage.put(key, TINY_PNG, 'image/png');

    const signed = await storage.signedUrl(key);
    expect(signed).not.toBeNull();
    const signedUrl = new URL(signed as string);
    expect(signedUrl.origin).toBe(minio.endpoint);
    expect(signedUrl.pathname).toBe(`/bkdash-item-images/${key}`);
    expect(signedUrl.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]+$/);

    const viaSigned = await fetch(signed as string);
    expect(viaSigned.status).toBe(200);
    expect(viaSigned.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await viaSigned.arrayBuffer()).equals(TINY_PNG)).toBe(true);

    // The bucket stays private: the same object without a signature is refused.
    const unsigned = await fetch(`${minio.endpoint}/bkdash-item-images/${key}`);
    expect(unsigned.status).toBe(403);
  });

  it('removes the object and reports the signed link as gone', async () => {
    const storage = storageFor('bkdash-item-images-remove');
    const key = 'items/removed.png';

    await storage.put(key, TINY_PNG, 'image/png');
    const before = await fetch((await storage.signedUrl(key)) as string);
    expect(before.status).toBe(200);

    await storage.remove(key);

    const after = await fetch((await storage.signedUrl(key)) as string);
    expect(after.status).toBe(404);
  });

  it('handles two processes racing to create the same bucket', async () => {
    const bucket = 'bkdash-item-images-race';
    const first = storageFor(bucket);
    const second = storageFor(bucket);

    await Promise.all([
      first.put('items/first.png', TINY_PNG, 'image/png'),
      second.put('items/second.png', TINY_PNG, 'image/png'),
    ]);

    for (const key of ['items/first.png', 'items/second.png']) {
      const response = await fetch((await first.signedUrl(key)) as string);
      expect(response.status).toBe(200);
    }
  });
});
