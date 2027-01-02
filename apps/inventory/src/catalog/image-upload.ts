import { itemImageStorageFailuresTotal } from '@bkdash/common';
import {
  ITEM_IMAGE_MAX_BYTES,
  newEventId,
  type ItemImageContentType,
  type ItemImageUploadMessage,
  type ItemImageUploadResponse,
} from '@bkdash/contracts';
import { ItemImageStorageUnavailableError, type ItemImageStorage } from './item-image.storage.js';

/** Extension stored beside each accepted content type. */
const IMAGE_EXTENSIONS: Record<ItemImageContentType, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

/** The file signature must match the declared content type: an HTML page
 * renamed `.png` is not an image and must never reach the bucket. */
export function matchesImageSignature(body: Buffer, contentType: ItemImageContentType): boolean {
  if (contentType === 'image/jpeg') {
    return body.length >= 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff;
  }
  if (contentType === 'image/png') {
    return (
      body.length >= 8 &&
      body[0] === 0x89 &&
      body[1] === 0x50 &&
      body[2] === 0x4e &&
      body[3] === 0x47 &&
      body[4] === 0x0d &&
      body[5] === 0x0a &&
      body[6] === 0x1a &&
      body[7] === 0x0a
    );
  }
  return (
    body.length >= 12 &&
    body.subarray(0, 4).toString('ascii') === 'RIFF' &&
    body.subarray(8, 12).toString('ascii') === 'WEBP'
  );
}

/** Records a storage failure without putting error text or keys in labels. */
export function recordImageStorageFailure(
  operation: 'put' | 'sign' | 'delete',
  error: unknown,
): void {
  itemImageStorageFailuresTotal.inc({
    operation,
    reason: error instanceof ItemImageStorageUnavailableError ? 'not_configured' : 'error',
  });
}

/** Signs an image key (or null); a signing failure never breaks a read. */
export async function signImageUrl(
  storage: ItemImageStorage,
  imageKey: string | null,
): Promise<string | null> {
  if (imageKey === null) return null;
  try {
    return await storage.signedUrl(imageKey);
  } catch (error) {
    recordImageStorageFailure('sign', error);
    return null;
  }
}

/** Signs many image keys in one storage call; a failure never breaks a read. */
export async function signImageUrlMap(
  storage: ItemImageStorage,
  imageKeys: readonly string[],
): Promise<Map<string, string | null>> {
  const keys = [...new Set(imageKeys)];
  const result = new Map<string, string | null>();
  if (keys.length === 0) return result;
  try {
    if (storage.signedUrls !== undefined) {
      const signed = await storage.signedUrls(keys);
      for (const key of keys) result.set(key, signed.get(key) ?? null);
    } else {
      const urls = await Promise.all(keys.map((key) => storage.signedUrl(key)));
      keys.forEach((key, index) => result.set(key, urls[index] ?? null));
    }
  } catch (error) {
    recordImageStorageFailure('sign', error);
    for (const key of keys) result.set(key, null);
  }
  return result;
}

/** Best-effort removal of an object the row no longer points at. */
export async function removeStoredImage(
  storage: ItemImageStorage,
  imageKey: string | null,
): Promise<void> {
  if (imageKey === null) return;
  try {
    await storage.remove(imageKey);
  } catch (error) {
    recordImageStorageFailure('delete', error);
  }
}

/**
 * Stores one uploaded image under `<keyPrefix>/<new id>.<ext>` and returns
 * its key plus a signed link. Invalid bytes answer `invalid_body`; a storage
 * or signing failure answers `service_unavailable` after best-effort cleanup.
 */
export async function storeUploadedImage(
  storage: ItemImageStorage,
  keyPrefix: 'items' | 'categories',
  message: ItemImageUploadMessage,
): Promise<ItemImageUploadResponse> {
  const body = Buffer.from(message.dataBase64, 'base64');
  if (
    body.length === 0 ||
    body.length > ITEM_IMAGE_MAX_BYTES ||
    !matchesImageSignature(body, message.contentType)
  ) {
    return { ok: false, reason: 'invalid_body' };
  }

  const key = `${keyPrefix}/${newEventId()}.${IMAGE_EXTENSIONS[message.contentType]}`;
  try {
    await storage.put(key, body, message.contentType);
  } catch (error) {
    recordImageStorageFailure('put', error);
    return { ok: false, reason: 'service_unavailable' };
  }
  const imageUrl = await signImageUrl(storage, key);
  if (imageUrl === null) {
    await removeStoredImage(storage, key);
    return { ok: false, reason: 'service_unavailable' };
  }
  return { ok: true, image: { imageKey: key, imageUrl } };
}
