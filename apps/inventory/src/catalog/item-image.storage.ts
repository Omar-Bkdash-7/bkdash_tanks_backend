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
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.hostname === ''
  ) {
    throw new Error(`invalid object storage endpoint: ${raw}`);
  }
  return { endpoint: url.origin };
}

function errorStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const metadata = (error as { $metadata?: { httpStatusCode?: unknown } })
    .$metadata;
  return typeof metadata?.httpStatusCode === 'number'
    ? metadata.httpStatusCode
    : undefined;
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
      options.publicEndpoint === undefined
        ? internal
        : parseEndpoint(options.publicEndpoint);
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
          await this.client.send(
            new CreateBucketCommand({ Bucket: this.bucket }),
          );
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
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
    );
  }

  async signedUrl(key: string): Promise<string | null> {
    return getSignedUrl(
      this.publicClient,
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      { expiresIn: this.urlTtlSeconds },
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
