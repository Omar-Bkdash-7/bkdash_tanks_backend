import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

/**
 * The object-store port for item images (docs/design/15-deferred.md:
 * "An object store (MinIO) and signed links").
 *
 * The bucket stays PRIVATE. Every read travels through a short-lived
 * presigned GET URL; the service never makes an object public. The S3 client
 * signs presigned URLs locally (no network call), so the signing client can
 * use the PUBLIC endpoint while uploads/deletes use the in-cluster endpoint.
 */
export interface ItemImageStorage {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  remove(key: string): Promise<void>;
  /** A presigned GET URL, or null when storage is not configured. */
  signedUrl(key: string): Promise<string | null>;
  /** Many presigned GET URLs in one call, keyed by image key. */
  signedUrls?(keys: readonly string[]): Promise<Map<string, string | null>>;
}

/** How long a signed image link stays valid (seconds). */
export const ITEM_IMAGE_URL_TTL_SECONDS = 3600;

/** The default bucket name when MINIO_BUCKET is not set. */
export const ITEM_IMAGE_DEFAULT_BUCKET = 'bkdash-item-images';

/** S3 signing region; MinIO ignores the region but SigV4 requires one. */
const OBJECT_STORAGE_REGION = 'us-east-1';

export class ItemImageStorageUnavailableError extends Error {
  constructor() {
    super('item image storage is not configured');
    this.name = 'ItemImageStorageUnavailableError';
  }
}

/**
 * The boot-without-storage adapter: bare boots and tests keep working, items
 * without an image work normally, and an upload refuses with
 * `storage_unavailable` instead of crashing the service.
 */
export class DisabledItemImageStorage implements ItemImageStorage {
  async put(): Promise<void> {
    throw new ItemImageStorageUnavailableError();
  }

  async remove(): Promise<void> {
    // Nothing was stored, so there is nothing to delete.
  }

  async signedUrl(): Promise<string | null> {
    return null;
  }

  async signedUrls(keys: readonly string[]): Promise<Map<string, string | null>> {
    return new Map(keys.map((key) => [key, null]));
  }
}

export interface MinioItemImageStorageOptions {
  /** Internal S3 API URL, e.g. http://minio:9000. */
  endpoint: string;
  accessKey: string;
  secretKey: string;
  bucket?: string;
  /** Public URL clients use for signed GET links; defaults to endpoint. */
  publicEndpoint?: string;
  urlTtlSeconds?: number;
}

interface ParsedEndpoint {
  endpoint: string;
}

function parseEndpoint(raw: string): ParsedEndpoint {
  const withScheme = raw.includes('://') ? raw : `http://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error(`invalid object storage endpoint: ${raw}`);
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.hostname === '') {
    throw new Error(`invalid object storage endpoint: ${raw}`);
  }
  return { endpoint: url.origin };
}

function errorStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const metadata = (error as { $metadata?: { httpStatusCode?: unknown } }).$metadata;
  return typeof metadata?.httpStatusCode === 'number' ? metadata.httpStatusCode : undefined;
}

function errorName(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const name = (error as { name?: unknown }).name;
  return typeof name === 'string' ? name : undefined;
}

function isNotFoundError(error: unknown): boolean {
  return (
    errorStatus(error) === 404 ||
    errorName(error) === 'NotFound' ||
    errorName(error) === 'NoSuchBucket'
  );
}

function isBucketAlreadyExists(error: unknown): boolean {
  return (
    errorStatus(error) === 409 ||
    errorName(error) === 'BucketAlreadyOwnedByYou' ||
    errorName(error) === 'BucketAlreadyExists'
  );
}

export class MinioItemImageStorage implements ItemImageStorage {
  private readonly client: S3Client;
  private readonly publicClient: S3Client;
  private readonly bucket: string;
  private readonly urlTtlSeconds: number;
  private bucketReady?: Promise<void>;

  constructor(options: MinioItemImageStorageOptions) {
    this.bucket = options.bucket ?? ITEM_IMAGE_DEFAULT_BUCKET;
    this.urlTtlSeconds = options.urlTtlSeconds ?? ITEM_IMAGE_URL_TTL_SECONDS;
    const internal = parseEndpoint(options.endpoint);
    const credentials = {
      accessKeyId: options.accessKey,
      secretAccessKey: options.secretKey,
    };
    this.client = new S3Client({
      region: OBJECT_STORAGE_REGION,
      endpoint: internal.endpoint,
      forcePathStyle: true,
      credentials,
    });
    const external =
      options.publicEndpoint === undefined ? internal : parseEndpoint(options.publicEndpoint);
    this.publicClient =
      external.endpoint === internal.endpoint
        ? this.client
        : new S3Client({
            region: OBJECT_STORAGE_REGION,
            endpoint: external.endpoint,
            forcePathStyle: true,
            credentials,
          });
  }

  /** Creates the private bucket once per process (or per reconnect). */
  private ensureBucket(): Promise<void> {
    this.bucketReady ??= (async () => {
      try {
        await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
      } catch (error) {
        if (!isNotFoundError(error)) throw error;
        try {
          await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
        } catch (createError) {
          // Two pods booting together can race to create it; the loser sees
          // the bucket already exists and carries on.
          if (!isBucketAlreadyExists(createError)) {
            throw createError;
          }
        }
      }
    })().catch((error: unknown) => {
      // Let a later request retry after the object store comes back.
      this.bucketReady = undefined;
      throw error;
    });
    return this.bucketReady;
  }

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.ensureBucket();
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentLength: body.length,
        ContentType: contentType,
      }),
    );
  }

  async remove(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  async signedUrl(key: string): Promise<string | null> {
    return getSignedUrl(
      this.publicClient,
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      { expiresIn: this.urlTtlSeconds },
    );
  }

  async signedUrls(keys: readonly string[]): Promise<Map<string, string | null>> {
    const result = new Map<string, string | null>();
    for (const key of new Set(keys)) {
      result.set(key, await this.signedUrl(key));
    }
    return result;
  }
}

export interface SupabaseItemImageStorageOptions {
  /** Project URL, e.g. https://<ref>.supabase.co. */
  url: string;
  /** service_role secret key; server-side only, never shipped in the app. */
  serviceRoleKey: string;
  bucket?: string;
  urlTtlSeconds?: number;
  /** Test seam; defaults to the runtime's global fetch. */
  fetch?: typeof fetch;
}

function parseSupabaseProjectUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`invalid Supabase project URL: ${raw}`);
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.hostname === '') {
    throw new Error(`invalid Supabase project URL: ${raw}`);
  }
  const path = url.pathname
    .replace(/\/+$/, '')
    .replace(/\/storage\/v1$/, '')
    .replace(/\/+$/, '');
  return `${url.origin}${path}`;
}

function encodeKey(key: string): string {
  return key.split('/').map(encodeURIComponent).join('/');
}

/**
 * Supabase Storage adapter over its private REST API.
 *
 * The bucket stays PRIVATE: uploads, deletes, bucket setup and signed URL
 * creation use the service_role key on the server only. Reads use the signed
 * URL returned by Supabase, valid for `urlTtlSeconds`.
 */
export class SupabaseItemImageStorage implements ItemImageStorage {
  private readonly storageUrl: string;
  private readonly serviceRoleKey: string;
  private readonly bucket: string;
  private readonly urlTtlSeconds: number;
  private readonly fetchImpl: typeof fetch;
  private bucketReady?: Promise<void>;
  /** Signed URLs stay valid for the configured TTL; reuse them until near expiry. */
  private readonly signedCache = new Map<string, { url: string; expiresAt: number }>();

  constructor(options: SupabaseItemImageStorageOptions) {
    const projectUrl = parseSupabaseProjectUrl(options.url);
    this.storageUrl = `${projectUrl}/storage/v1`;
    this.serviceRoleKey = options.serviceRoleKey;
    this.bucket = options.bucket ?? ITEM_IMAGE_DEFAULT_BUCKET;
    this.urlTtlSeconds = options.urlTtlSeconds ?? ITEM_IMAGE_URL_TTL_SECONDS;
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  private request(
    path: string,
    init: {
      method?: string;
      headers?: Record<string, string>;
      body?: BodyInit;
    } = {},
  ): Promise<Response> {
    return this.fetchImpl(`${this.storageUrl}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        apikey: this.serviceRoleKey,
        Authorization: `Bearer ${this.serviceRoleKey}`,
        ...init.headers,
      },
      ...(init.body === undefined ? {} : { body: init.body }),
    });
  }

  private objectPath(key: string): string {
    return `${encodeURIComponent(this.bucket)}/${encodeKey(key)}`;
  }

  /** Creates the private bucket once per process (or per reconnect). */
  private ensureBucket(): Promise<void> {
    this.bucketReady ??= (async () => {
      const check = await this.request(`/bucket/${encodeURIComponent(this.bucket)}`);
      if (check.ok) return;
      if (check.status !== 404) {
        throw new Error(`item image bucket check failed: HTTP ${check.status}`);
      }
      const created = await this.request('/bucket', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: this.bucket,
          name: this.bucket,
          public: false,
        }),
      });
      if (!created.ok && created.status !== 409) {
        throw new Error(`item image bucket create failed: HTTP ${created.status}`);
      }
    })().catch((error: unknown) => {
      // Let a later request retry after the storage service comes back.
      this.bucketReady = undefined;
      throw error;
    });
    return this.bucketReady;
  }

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.ensureBucket();
    const response = await this.request(`/object/${this.objectPath(key)}`, {
      method: 'POST',
      headers: { 'Content-Type': contentType },
      body: new Uint8Array(body),
    });
    if (!response.ok) {
      throw new Error(`item image upload failed: HTTP ${response.status}`);
    }
  }

  async remove(key: string): Promise<void> {
    const response = await this.request(`/object/${this.objectPath(key)}`, {
      method: 'DELETE',
    });
    if (!response.ok && response.status !== 404) {
      throw new Error(`item image delete failed: HTTP ${response.status}`);
    }
  }

  private resolveSigned(signed: string): string {
    if (/^https?:\/\//i.test(signed)) return signed;
    return `${this.storageUrl}${signed.startsWith('/') ? '' : '/'}${signed}`;
  }

  async signedUrl(key: string): Promise<string | null> {
    const response = await this.request(`/object/sign/${this.objectPath(key)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expiresIn: this.urlTtlSeconds }),
    });
    if (!response.ok) {
      throw new Error(`item image sign failed: HTTP ${response.status}`);
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new Error('item image sign failed: invalid response');
    }
    const signed =
      typeof payload === 'object' && payload !== null
        ? (payload as { signedURL?: unknown }).signedURL
        : undefined;
    if (typeof signed !== 'string' || signed === '') {
      throw new Error('item image sign failed: invalid response');
    }
    return this.resolveSigned(signed);
  }

  /**
   * Signs many keys with ONE Supabase request and caches the answers until
   * shortly before they expire. Per-key signing was one network round trip
   * per row, which made a 35-item list slower than the RPC timeout.
   */
  async signedUrls(keys: readonly string[]): Promise<Map<string, string | null>> {
    const result = new Map<string, string | null>();
    const now = Date.now();
    const missing: string[] = [];
    for (const key of new Set(keys)) {
      const hit = this.signedCache.get(key);
      if (hit !== undefined && hit.expiresAt > now) {
        result.set(key, hit.url);
      } else {
        missing.push(key);
      }
    }
    if (missing.length === 0) return result;

    const response = await this.request(`/object/sign/${encodeURIComponent(this.bucket)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expiresIn: this.urlTtlSeconds, paths: missing }),
    });
    if (!response.ok) {
      throw new Error(`item image sign failed: HTTP ${response.status}`);
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new Error('item image sign failed: invalid response');
    }
    if (!Array.isArray(payload)) {
      throw new Error('item image sign failed: invalid response');
    }

    const marginSeconds = Math.min(300, Math.floor(this.urlTtlSeconds / 2));
    const expiresAt = now + Math.max(0, this.urlTtlSeconds - marginSeconds) * 1000;
    for (const entry of payload) {
      if (typeof entry !== 'object' || entry === null) continue;
      const rawPath = (entry as { path?: unknown }).path;
      const signed = (entry as { signedURL?: unknown }).signedURL;
      if (typeof rawPath !== 'string' || typeof signed !== 'string' || signed === '') continue;
      const prefix = `${this.bucket}/`;
      const key = rawPath.startsWith(prefix) ? rawPath.slice(prefix.length) : rawPath;
      if (!missing.includes(key)) continue;
      const url = this.resolveSigned(signed);
      result.set(key, url);
      if (expiresAt > now) this.signedCache.set(key, { url, expiresAt });
    }
    for (const key of missing) {
      if (!result.has(key)) result.set(key, null);
    }
    return result;
  }
}

export interface ItemImageStorageEnv {
  readonly SUPABASE_URL?: string;
  readonly SUPABASE_SERVICE_ROLE_KEY?: string;
  readonly SUPABASE_STORAGE_BUCKET?: string;
  readonly MINIO_ENDPOINT?: string;
  readonly MINIO_ACCESS_KEY?: string;
  readonly MINIO_SECRET_KEY?: string;
  readonly MINIO_BUCKET?: string;
  readonly MINIO_PUBLIC_ENDPOINT?: string;
}

/**
 * Builds the configured storage, or the disabled adapter when neither backend
 * has its required credentials. Supabase is preferred when SUPABASE_URL and
 * SUPABASE_SERVICE_ROLE_KEY are both set; otherwise MinIO is used when its
 * three credentials are set. A partial configuration is ignored rather than
 * half-applied, so a single stray variable never disables a working backend.
 */
export function createItemImageStorage(env: ItemImageStorageEnv = process.env): ItemImageStorage {
  const supabaseUrl = env.SUPABASE_URL?.trim() ?? '';
  const supabaseKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim() ?? '';
  if (supabaseUrl !== '' && supabaseKey !== '') {
    const bucket = env.SUPABASE_STORAGE_BUCKET?.trim();
    return new SupabaseItemImageStorage({
      url: supabaseUrl,
      serviceRoleKey: supabaseKey,
      ...(bucket ? { bucket } : {}),
    });
  }
  const endpoint = env.MINIO_ENDPOINT?.trim() ?? '';
  const accessKey = env.MINIO_ACCESS_KEY?.trim() ?? '';
  const secretKey = env.MINIO_SECRET_KEY?.trim() ?? '';
  if (endpoint === '' || accessKey === '' || secretKey === '') {
    return new DisabledItemImageStorage();
  }
  const bucket = env.MINIO_BUCKET?.trim();
  const publicEndpoint = env.MINIO_PUBLIC_ENDPOINT?.trim();
  return new MinioItemImageStorage({
    endpoint,
    accessKey,
    secretKey,
    ...(bucket ? { bucket } : {}),
    ...(publicEndpoint ? { publicEndpoint } : {}),
  });
}
