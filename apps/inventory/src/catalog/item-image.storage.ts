import { Client } from 'minio';

/**
 * The object-store port for item images (docs/design/15-deferred.md:
 * "An object store (MinIO) and signed links").
 *
 * The bucket stays PRIVATE. Every read travels through a short-lived
 * presigned GET URL; the service never makes an object public. The MinIO
 * client signs locally (no network call), so the signing client can use the
 * PUBLIC endpoint while uploads/deletes use the in-cluster endpoint.
 */
export interface ItemImageStorage {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  remove(key: string): Promise<void>;
  /** A presigned GET URL, or null when storage is not configured. */
  signedUrl(key: string): Promise<string | null>;
}

/** How long a signed image link stays valid (seconds). */
export const ITEM_IMAGE_URL_TTL_SECONDS = 3600;

/** The default bucket name when MINIO_BUCKET is not set. */
export const ITEM_IMAGE_DEFAULT_BUCKET = 'bkdash-item-images';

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
  endPoint: string;
  port: number;
  useSSL: boolean;
}

function parseEndpoint(raw: string): ParsedEndpoint {
  const withScheme = raw.includes('://') ? raw : `http://${raw}`;
  const url = new URL(withScheme);
  const useSSL = url.protocol === 'https:';
  const port = url.port === '' ? (useSSL ? 443 : 80) : Number(url.port);
  if (url.hostname === '' || !Number.isInteger(port) || port <= 0) {
    throw new Error(`invalid object storage endpoint: ${raw}`);
  }
  return { endPoint: url.hostname, port, useSSL };
}

export class MinioItemImageStorage implements ItemImageStorage {
  private readonly client: Client;
  private readonly publicClient: Client;
  private readonly bucket: string;
  private readonly urlTtlSeconds: number;
  private bucketReady?: Promise<void>;

  constructor(options: MinioItemImageStorageOptions) {
    this.bucket = options.bucket ?? ITEM_IMAGE_DEFAULT_BUCKET;
    this.urlTtlSeconds = options.urlTtlSeconds ?? ITEM_IMAGE_URL_TTL_SECONDS;
    const internal = parseEndpoint(options.endpoint);
    this.client = new Client({
      ...internal,
      accessKey: options.accessKey,
      secretKey: options.secretKey,
    });
    const external =
      options.publicEndpoint === undefined
        ? internal
        : parseEndpoint(options.publicEndpoint);
    this.publicClient =
      external.endPoint === internal.endPoint &&
      external.port === internal.port &&
      external.useSSL === internal.useSSL
        ? this.client
        : new Client({
            ...external,
            accessKey: options.accessKey,
            secretKey: options.secretKey,
          });
  }

  /** Creates the private bucket once per process (or per reconnect). */
  private ensureBucket(): Promise<void> {
    this.bucketReady ??= (async () => {
      const exists = await this.client.bucketExists(this.bucket);
      if (!exists) {
        try {
          await this.client.makeBucket(this.bucket);
        } catch (error) {
          // Two pods booting together can race to create it; the loser sees
          // the bucket already exists and carries on.
          const code = (error as { code?: string }).code ?? '';
          if (code !== 'BucketAlreadyOwnedByYou' && code !== 'BucketAlreadyExists') {
            throw error;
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
    await this.client.putObject(this.bucket, key, body, body.length, {
      'Content-Type': contentType,
    });
  }

  async remove(key: string): Promise<void> {
    await this.client.removeObject(this.bucket, key);
  }

  async signedUrl(key: string): Promise<string | null> {
    return this.publicClient.presignedGetObject(
      this.bucket,
      key,
      this.urlTtlSeconds,
    );
  }
}

export interface ItemImageStorageEnv {
  readonly MINIO_ENDPOINT?: string;
  readonly MINIO_ACCESS_KEY?: string;
  readonly MINIO_SECRET_KEY?: string;
  readonly MINIO_BUCKET?: string;
  readonly MINIO_PUBLIC_ENDPOINT?: string;
}

/**
 * Builds the configured storage, or the disabled adapter when the three
 * credentials are absent. A partial configuration (endpoint without keys)
 * also stays disabled: the service must not hold a half-written secret.
 */
export function createItemImageStorage(
  env: ItemImageStorageEnv = process.env,
): ItemImageStorage {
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
