import { describe, expect, it } from 'vitest';
import { itemImageStorageFailuresTotal } from '@bkdash/common';
import { OutboxService } from '@bkdash/outbox';
import type { PrismaService } from '../prisma/prisma.service.js';
import {
  ItemImageStorageUnavailableError,
  type ItemImageStorage,
} from './item-image.storage.js';
import { ItemsService } from './items.service.js';

const ACTOR = { userId: '0190f0aa-0000-7000-8000-000000000001' };
const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00,
]);

async function storageFailures(
  operation: string,
  reason: string,
): Promise<number> {
  const metric = await itemImageStorageFailuresTotal.get();
  return metric.values
    .filter(
      (value) =>
        value.labels.operation === operation && value.labels.reason === reason,
    )
    .reduce((sum, value) => sum + value.value, 0);
}

function serviceWith(storage: ItemImageStorage): ItemsService {
  return new ItemsService({
    prisma: {} as PrismaService,
    outbox: new OutboxService(),
    storage,
  });
}

const upload = {
  actor: ACTOR,
  contentType: 'image/png' as const,
  dataBase64: PNG.toString('base64'),
};

describe('ItemsService image storage failure metrics', () => {
  it('separates a deployment without storage from an object-store error', async () => {
    const notConfiguredBefore = await storageFailures('put', 'not_configured');
    const errorBefore = await storageFailures('put', 'error');

    const disabled = serviceWith({
      put: async () => {
        throw new ItemImageStorageUnavailableError();
      },
      remove: async () => undefined,
      signedUrl: async () => null,
    });
    await expect(disabled.uploadImage(upload)).resolves.toEqual({
      ok: false,
      reason: 'service_unavailable',
    });

    const broken = serviceWith({
      put: async () => {
        throw new Error('minio unreachable');
      },
      remove: async () => undefined,
      signedUrl: async () => null,
    });
    await expect(broken.uploadImage(upload)).resolves.toEqual({
      ok: false,
      reason: 'service_unavailable',
    });

    expect(await storageFailures('put', 'not_configured')).toBe(
      notConfiguredBefore + 1,
    );
    expect(await storageFailures('put', 'error')).toBe(errorBefore + 1);
  });

  it('counts signing and cleanup failures without failing the response', async () => {
    const signBefore = await storageFailures('sign', 'error');
    const deleteBefore = await storageFailures('delete', 'error');

    const service = serviceWith({
      put: async () => undefined,
      remove: async () => {
        throw new Error('delete denied');
      },
      signedUrl: async () => {
        throw new Error('sign failed');
      },
    });
    await expect(service.uploadImage(upload)).resolves.toEqual({
      ok: false,
      reason: 'service_unavailable',
    });

    expect(await storageFailures('sign', 'error')).toBe(signBefore + 1);
    expect(await storageFailures('delete', 'error')).toBe(deleteBefore + 1);
  });
});
