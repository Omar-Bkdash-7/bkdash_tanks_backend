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
  SupabaseItemImageStorage,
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
      { SUPABASE_URL: 'https://abc.supabase.co' },
      { SUPABASE_SERVICE_ROLE_KEY: 'service-role-key' },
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

  it('prefers Supabase Storage when its URL and service key are configured', () => {
    const storage = createItemImageStorage({
      SUPABASE_URL: 'https://abc.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
      MINIO_ENDPOINT: 'http://minio:9000',
      MINIO_ACCESS_KEY: 'access',
      MINIO_SECRET_KEY: 'secret',
    });
    expect(storage).toBeInstanceOf(SupabaseItemImageStorage);
  });

  it('falls back to MinIO when the Supabase configuration is incomplete', () => {
    const storage = createItemImageStorage({
      SUPABASE_URL: 'https://abc.supabase.co',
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
    expect(names.filter((name) => name === 'HeadBucketCommand')).toHaveLength(1);
    expect(names.filter((name) => name === 'CreateBucketCommand')).toHaveLength(1);
    expect(names.filter((name) => name === 'PutObjectCommand')).toHaveLength(2);
  });

  it('retries bucket setup after a transient failure', async () => {
    const send = vi
      .spyOn(S3Client.prototype, 'send')
      .mockRejectedValueOnce(awsError('ServiceUnavailable', 503))
      .mockResolvedValueOnce({} as never)
      .mockResolvedValueOnce({} as never);

    const storage = new MinioItemImageStorage(OPTIONS);
    await expect(storage.put('items/a.png', Buffer.from('a'), 'image/png')).rejects.toThrow(
      'ServiceUnavailable',
    );

    await storage.put('items/a.png', Buffer.from('a'), 'image/png');
    const names = send.mock.calls.map((call) => commandName(call[0]));
    expect(names).toEqual(['HeadBucketCommand', 'HeadBucketCommand', 'PutObjectCommand']);
  });

  it('does not create the bucket when the head check fails for another reason', async () => {
    const send = vi
      .spyOn(S3Client.prototype, 'send')
      .mockRejectedValueOnce(awsError('Forbidden', 403));

    const storage = new MinioItemImageStorage(OPTIONS);
    await expect(storage.put('items/a.png', Buffer.from('a'), 'image/png')).rejects.toThrow(
      'Forbidden',
    );

    expect(send).toHaveBeenCalledTimes(1);
    expect(commandName(send.mock.calls[0][0])).toBe('HeadBucketCommand');
  });

  it('surfaces a create-bucket failure other than already-exists', async () => {
    const send = vi
      .spyOn(S3Client.prototype, 'send')
      .mockRejectedValueOnce(awsError('NoSuchBucket', 404))
      .mockRejectedValueOnce(awsError('AccessDenied', 403));

    const storage = new MinioItemImageStorage(OPTIONS);
    await expect(storage.put('items/a.png', Buffer.from('a'), 'image/png')).rejects.toThrow(
      'AccessDenied',
    );

    const names = send.mock.calls.map((call) => commandName(call[0]));
    expect(names).toEqual(['HeadBucketCommand', 'CreateBucketCommand']);
  });

  it('removes an object without checking the bucket', async () => {
    const send = vi.spyOn(S3Client.prototype, 'send').mockResolvedValueOnce({} as never);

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

type FetchCall = [input: string, init: RequestInit];

function response(status: number, body?: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' } }),
  });
}

const SUPABASE_OPTIONS = {
  url: 'https://abc.supabase.co',
  serviceRoleKey: 'service-role-key',
};

describe('SupabaseItemImageStorage', () => {
  function fakeFetch(...responses: Response[]) {
    const calls: FetchCall[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push([String(input), init ?? {}]);
      const next = responses.shift();
      if (next === undefined) throw new Error('unexpected fetch call');
      return next;
    });
    return { calls, fetch: fetchImpl as unknown as typeof fetch };
  }

  it('creates the private bucket when missing and uploads with service auth', async () => {
    const { calls, fetch } = fakeFetch(response(404), response(200), response(200));
    const storage = new SupabaseItemImageStorage({ ...SUPABASE_OPTIONS, fetch });
    const body = Buffer.from('png-bytes');

    await storage.put('items/a.png', body, 'image/png');

    expect(calls).toHaveLength(3);
    const [check, create, upload] = calls;
    expect(check[0]).toBe('https://abc.supabase.co/storage/v1/bucket/bkdash-item-images');
    expect(check[1].method).toBe('GET');
    expect(create[0]).toBe('https://abc.supabase.co/storage/v1/bucket');
    expect(create[1].method).toBe('POST');
    expect(JSON.parse(String(create[1].body))).toEqual({
      id: 'bkdash-item-images',
      name: 'bkdash-item-images',
      public: false,
    });
    expect(upload[0]).toBe(
      'https://abc.supabase.co/storage/v1/object/bkdash-item-images/items/a.png',
    );
    expect(upload[1].method).toBe('POST');
    for (const [, init] of calls) {
      expect(init.headers).toMatchObject({
        apikey: 'service-role-key',
        Authorization: 'Bearer service-role-key',
      });
    }
    expect(upload[1].headers).toMatchObject({ 'Content-Type': 'image/png' });
    expect(Buffer.from(upload[1].body as Uint8Array).equals(body)).toBe(true);
  });

  it('tolerates losing the bucket-creation race and reuses the ready bucket', async () => {
    const { calls, fetch } = fakeFetch(response(404), response(409), response(200), response(200));
    const storage = new SupabaseItemImageStorage({
      ...SUPABASE_OPTIONS,
      bucket: 'private-images',
      fetch,
    });

    await Promise.all([
      storage.put('items/a.png', Buffer.from('a'), 'image/png'),
      storage.put('items/b.png', Buffer.from('b'), 'image/png'),
    ]);

    expect(calls.map(([url]) => url)).toEqual([
      'https://abc.supabase.co/storage/v1/bucket/private-images',
      'https://abc.supabase.co/storage/v1/bucket',
      'https://abc.supabase.co/storage/v1/object/private-images/items/a.png',
      'https://abc.supabase.co/storage/v1/object/private-images/items/b.png',
    ]);
  });

  it('retries bucket setup after a transient failure', async () => {
    const { calls, fetch } = fakeFetch(response(503), response(200), response(200));
    const storage = new SupabaseItemImageStorage({ ...SUPABASE_OPTIONS, fetch });

    await expect(storage.put('items/a.png', Buffer.from('a'), 'image/png')).rejects.toThrow(
      'item image bucket check failed: HTTP 503',
    );
    await storage.put('items/a.png', Buffer.from('a'), 'image/png');

    expect(calls.map(([url]) => url)).toEqual([
      'https://abc.supabase.co/storage/v1/bucket/bkdash-item-images',
      'https://abc.supabase.co/storage/v1/bucket/bkdash-item-images',
      'https://abc.supabase.co/storage/v1/object/bkdash-item-images/items/a.png',
    ]);
  });

  it('does not create the bucket when the check fails for another reason', async () => {
    const { calls, fetch } = fakeFetch(response(403));
    const storage = new SupabaseItemImageStorage({ ...SUPABASE_OPTIONS, fetch });

    await expect(storage.put('items/a.png', Buffer.from('a'), 'image/png')).rejects.toThrow(
      'item image bucket check failed: HTTP 403',
    );
    expect(calls).toHaveLength(1);
  });

  it('surfaces a create-bucket failure other than already-exists', async () => {
    const { calls, fetch } = fakeFetch(response(404), response(403));
    const storage = new SupabaseItemImageStorage({ ...SUPABASE_OPTIONS, fetch });

    await expect(storage.put('items/a.png', Buffer.from('a'), 'image/png')).rejects.toThrow(
      'item image bucket create failed: HTTP 403',
    );
    expect(calls).toHaveLength(2);
  });

  it('signs private URLs with the configured TTL and resolves them against storage/v1', async () => {
    const { calls, fetch } = fakeFetch(
      response(200, {
        signedURL: '/object/sign/private-images/items/a.png?token=abc',
      }),
    );
    const storage = new SupabaseItemImageStorage({
      ...SUPABASE_OPTIONS,
      url: 'https://abc.supabase.co/storage/v1/',
      bucket: 'private-images',
      urlTtlSeconds: 120,
      fetch,
    });

    const signed = await storage.signedUrl('items/a.png');

    expect(signed).toBe(
      'https://abc.supabase.co/storage/v1/object/sign/private-images/items/a.png?token=abc',
    );
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe(
      'https://abc.supabase.co/storage/v1/object/sign/private-images/items/a.png',
    );
    expect(calls[0][1].method).toBe('POST');
    expect(calls[0][1].headers).toMatchObject({
      'Content-Type': 'application/json',
    });
    expect(JSON.parse(String(calls[0][1].body))).toEqual({ expiresIn: 120 });
  });

  it('keeps an absolute signed URL and rejects a malformed sign answer', async () => {
    const absolute = fakeFetch(response(200, { signedURL: 'https://cdn.example.test/signed.png' }));
    const absoluteStorage = new SupabaseItemImageStorage({
      ...SUPABASE_OPTIONS,
      fetch: absolute.fetch,
    });
    await expect(absoluteStorage.signedUrl('items/a.png')).resolves.toBe(
      'https://cdn.example.test/signed.png',
    );

    const malformed = fakeFetch(response(200, { signedURL: 42 }));
    const malformedStorage = new SupabaseItemImageStorage({
      ...SUPABASE_OPTIONS,
      fetch: malformed.fetch,
    });
    await expect(malformedStorage.signedUrl('items/a.png')).rejects.toThrow(
      'item image sign failed: invalid response',
    );
  });

  it('removes an object and treats a missing object as already removed', async () => {
    const { calls, fetch } = fakeFetch(response(200), response(404));
    const storage = new SupabaseItemImageStorage({ ...SUPABASE_OPTIONS, fetch });

    await expect(storage.remove('items/a.png')).resolves.toBeUndefined();
    await expect(storage.remove('items/a.png')).resolves.toBeUndefined();

    expect(calls).toHaveLength(2);
    expect(calls[0][0]).toBe(
      'https://abc.supabase.co/storage/v1/object/bkdash-item-images/items/a.png',
    );
    expect(calls[0][1].method).toBe('DELETE');
  });

  it('surfaces upload, sign and delete failures', async () => {
    const upload = new SupabaseItemImageStorage({
      ...SUPABASE_OPTIONS,
      fetch: fakeFetch(response(200), response(500)).fetch,
    });
    await expect(upload.put('items/a.png', Buffer.from('a'), 'image/png')).rejects.toThrow(
      'item image upload failed: HTTP 500',
    );

    const sign = new SupabaseItemImageStorage({
      ...SUPABASE_OPTIONS,
      fetch: fakeFetch(response(500)).fetch,
    });
    await expect(sign.signedUrl('items/a.png')).rejects.toThrow('item image sign failed: HTTP 500');

    const remove = new SupabaseItemImageStorage({
      ...SUPABASE_OPTIONS,
      fetch: fakeFetch(response(500)).fetch,
    });
    await expect(remove.remove('items/a.png')).rejects.toThrow(
      'item image delete failed: HTTP 500',
    );
  });

  it('rejects an invalid project URL', () => {
    expect(() => new SupabaseItemImageStorage({ ...SUPABASE_OPTIONS, url: 'not a url' })).toThrow(
      'invalid Supabase project URL',
    );
    expect(
      () =>
        new SupabaseItemImageStorage({
          ...SUPABASE_OPTIONS,
          url: 'ftp://abc.supabase.co',
        }),
    ).toThrow('invalid Supabase project URL');
  });
});
