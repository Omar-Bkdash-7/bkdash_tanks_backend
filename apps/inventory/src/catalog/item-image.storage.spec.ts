import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import {
  DisabledItemImageStorage,
  ItemImageStorageUnavailableError,
  MinioItemImageStorage,
  createItemImageStorage,
} from './item-image.storage.js';

function commandName(command: unknown): string {
  return (command as { constructor: { name: string } }).constructor.name;
}

function commandInput(command: unknown): Record<string, unknown> {
  return (command as { input: Record<string, unknown> }).input;
}

function awsError(name: string, status: number): Error {
  return Object.assign(new Error(name), {
    name,
    $metadata: { httpStatusCode: status },
  });
}

const OPTIONS = {
  endpoint: 'http://minio:9000',
  accessKey: 'access-key',
  secretKey: 'secret-key',
};

describe('createItemImageStorage', () => {
  it('stays disabled unless endpoint and both keys are configured', async () => {
    for (const env of [
      {},
      { MINIO_ENDPOINT: 'http://minio:9000' },
      {
        MINIO_ENDPOINT: 'http://minio:9000',
        MINIO_ACCESS_KEY: 'access',
      },
      {
        MINIO_ACCESS_KEY: 'access',
        MINIO_SECRET_KEY: 'secret',
      },
      {
        MINIO_ENDPOINT: '   ',
        MINIO_ACCESS_KEY: 'access',
        MINIO_SECRET_KEY: 'secret',
      },
    ]) {
      const storage = createItemImageStorage(env);
      expect(storage).toBeInstanceOf(DisabledItemImageStorage);
      await expect(
        storage.put('items/a.png', Buffer.from('x'), 'image/png'),
      ).rejects.toBeInstanceOf(ItemImageStorageUnavailableError);
      await expect(storage.remove('items/a.png')).resolves.toBeUndefined();
      await expect(storage.signedUrl('items/a.png')).resolves.toBeNull();
    }
  });

  it('builds the S3-backed storage when fully configured', () => {
    const storage = createItemImageStorage({
      MINIO_ENDPOINT: 'http://minio:9000',
      MINIO_ACCESS_KEY: 'access',
      MINIO_SECRET_KEY: 'secret',
    });
    expect(storage).toBeInstanceOf(MinioItemImageStorage);
  });

  it('rejects an invalid endpoint', () => {
    expect(
      () =>
        new MinioItemImageStorage({
          ...OPTIONS,
          endpoint: 'http://',
        }),
    ).toThrow('invalid object storage endpoint');
  });
});

describe('MinioItemImageStorage', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('signs path-style GET URLs against the public endpoint with the configured TTL', async () => {
    const storage = new MinioItemImageStorage({
      ...OPTIONS,
      publicEndpoint: 'https://media.example.test',
      bucket: 'private-images',
      urlTtlSeconds: 120,
    });

    const signed = await storage.signedUrl('items/a.png');
    expect(signed).not.toBeNull();
    const url = new URL(signed as string);
    expect(url.origin).toBe('https://media.example.test');
    expect(url.pathname).toBe('/private-images/items/a.png');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('120');
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]+$/);
  });

  it('defaults the bucket, TTL, and public signing endpoint', async () => {
    const storage = new MinioItemImageStorage(OPTIONS);

    const signed = await storage.signedUrl('items/a.png');
    expect(signed).not.toBeNull();
    const url = new URL(signed as string);
    expect(url.origin).toBe('http://minio:9000');
    expect(url.pathname).toBe('/bkdash-item-images/items/a.png');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('3600');
  });

  it('creates the private bucket when missing and then uploads the object', async () => {
    const send = vi
      .spyOn(S3Client.prototype, 'send')
      .mockRejectedValueOnce(awsError('NotFound', 404))
      .mockResolvedValueOnce({} as never)
      .mockResolvedValueOnce({} as never);

    const storage = new MinioItemImageStorage(OPTIONS);
    const body = Buffer.from('png-bytes');
    await storage.put('items/a.png', body, 'image/png');

    expect(send).toHaveBeenCalledTimes(3);
    const commands = send.mock.calls.map((call) => call[0]);
    expect(commands[0]).toBeInstanceOf(HeadBucketCommand);
    expect(commands[1]).toBeInstanceOf(CreateBucketCommand);
    expect(commands[2]).toBeInstanceOf(PutObjectCommand);
    expect(commandInput(commands[0])).toMatchObject({
      Bucket: 'bkdash-item-images',
    });
    expect(commandInput(commands[1])).toMatchObject({
      Bucket: 'bkdash-item-images',
    });
    expect(commandInput(commands[2])).toMatchObject({
      Bucket: 'bkdash-item-images',
      Key: 'items/a.png',
      Body: body,
      ContentLength: body.length,
      ContentType: 'image/png',
    });
  });

  it('tolerates losing the bucket-creation race and reuses the ready bucket', async () => {
    const send = vi
      .spyOn(S3Client.prototype, 'send')
      .mockRejectedValueOnce(awsError('NotFound', 404))
      .mockRejectedValueOnce(awsError('BucketAlreadyOwnedByYou', 409))
      .mockResolvedValue({} as never);

    const storage = new MinioItemImageStorage(OPTIONS);
    await Promise.all([
      storage.put('items/a.png', Buffer.from('a'), 'image/png'),
      storage.put('items/b.png', Buffer.from('b'), 'image/png'),
    ]);

    const names = send.mock.calls.map((call) => commandName(call[0]));
    expect(names.filter((name) => name === 'HeadBucketCommand')).toHaveLength(
      1,
    );
    expect(names.filter((name) => name === 'CreateBucketCommand')).toHaveLength(
      1,
    );
    expect(names.filter((name) => name === 'PutObjectCommand')).toHaveLength(2);
  });

  it('retries bucket setup after a transient failure', async () => {
    const send = vi
      .spyOn(S3Client.prototype, 'send')
      .mockRejectedValueOnce(awsError('ServiceUnavailable', 503))
      .mockResolvedValueOnce({} as never)
      .mockResolvedValueOnce({} as never);

    const storage = new MinioItemImageStorage(OPTIONS);
    await expect(
      storage.put('items/a.png', Buffer.from('a'), 'image/png'),
    ).rejects.toThrow('ServiceUnavailable');

    await storage.put('items/a.png', Buffer.from('a'), 'image/png');
    const names = send.mock.calls.map((call) => commandName(call[0]));
    expect(names).toEqual([
      'HeadBucketCommand',
      'HeadBucketCommand',
      'PutObjectCommand',
    ]);
  });

  it('does not create the bucket when the head check fails for another reason', async () => {
    const send = vi
      .spyOn(S3Client.prototype, 'send')
      .mockRejectedValueOnce(awsError('Forbidden', 403));

    const storage = new MinioItemImageStorage(OPTIONS);
    await expect(
      storage.put('items/a.png', Buffer.from('a'), 'image/png'),
    ).rejects.toThrow('Forbidden');

    expect(send).toHaveBeenCalledTimes(1);
    expect(commandName(send.mock.calls[0][0])).toBe('HeadBucketCommand');
  });

  it('surfaces a create-bucket failure other than already-exists', async () => {
    const send = vi
      .spyOn(S3Client.prototype, 'send')
      .mockRejectedValueOnce(awsError('NoSuchBucket', 404))
      .mockRejectedValueOnce(awsError('AccessDenied', 403));

    const storage = new MinioItemImageStorage(OPTIONS);
    await expect(
      storage.put('items/a.png', Buffer.from('a'), 'image/png'),
    ).rejects.toThrow('AccessDenied');

    const names = send.mock.calls.map((call) => commandName(call[0]));
    expect(names).toEqual(['HeadBucketCommand', 'CreateBucketCommand']);
  });

  it('removes an object without checking the bucket', async () => {
    const send = vi
      .spyOn(S3Client.prototype, 'send')
      .mockResolvedValueOnce({} as never);

    const storage = new MinioItemImageStorage(OPTIONS);
    await storage.remove('items/a.png');

    expect(send).toHaveBeenCalledTimes(1);
    const command = send.mock.calls[0][0];
    expect(command).toBeInstanceOf(DeleteObjectCommand);
    expect(commandInput(command)).toMatchObject({
      Bucket: 'bkdash-item-images',
      Key: 'items/a.png',
    });
  });
});
