import {
  INVENTORY_ITEM_CHANGED_EVENT,
  ITEM_IMAGE_MAX_BYTES,
  makeEventEnvelope,
  newEventId,
  type ItemArchiveMessage,
  type ItemArchiveResponse,
  type ItemCreateMessage,
  type ItemCreateResponse,
  type ItemImageContentType,
  type ItemImageUploadMessage,
  type ItemImageUploadResponse,
  type ItemImagesMessage,
  type ItemImagesResponse,
  type ItemResolveMessage,
  type ItemResolveResponse,
  type ItemSnapshot,
  type ItemUpdateMessage,
  type ItemUpdateResponse,
  type ItemsListMessage,
  type ItemsListResponse,
  type TankSpecFields,
} from '@bkdash/contracts';
import { itemImageStorageFailuresTotal } from '@bkdash/common';
import type { RpcHandlerContext } from '@bkdash/messaging';
import { OutboxService } from '@bkdash/outbox';
import type { Prisma } from '../generated/prisma/client.js';
import {
  DisabledItemImageStorage,
  ItemImageStorageUnavailableError,
  type ItemImageStorage,
} from './item-image.storage.js';

/** Structural surface the catalogue needs (a client or a transaction). */
type DbClient = Pick<
  Prisma.TransactionClient,
  'item' | 'unit' | 'itemCategory' | 'tankSpec' | '$queryRawUnsafe'
> & {
  $transaction<R>(
    fn: (tx: Prisma.TransactionClient) => Promise<R>,
    options?: { maxWait?: number; timeout?: number },
  ): Promise<R>;
};

/** What an update decided inside its transaction (the duplicate reasons come
 * from the P2002 catch around it, the rest from the checks under the lock). */
type ItemUpdateDecision =
  | { ok: true; item: ItemWithRelations; previousImageKey: string | null }
  | {
      ok: false;
      reason:
        | 'not_found'
        | 'version_conflict'
        | 'sku_immutable'
        | 'unit_immutable'
        | 'unknown_unit'
        | 'unknown_category'
        | 'tank_spec_required'
        | 'tank_spec_not_allowed';
    };

/** What every snapshot needs beside the item row itself. */
export const ITEM_INCLUDE = {
  unit: { select: { name: true } },
  tankSpec: true,
} satisfies Prisma.ItemInclude;

type ItemWithRelations = Prisma.ItemGetPayload<{ include: typeof ITEM_INCLUDE }>;

export interface ItemsServiceOptions {
  prisma: DbClient;
  outbox: OutboxService;
  storage?: ItemImageStorage;
}

const IMAGE_EXTENSIONS: Record<ItemImageContentType, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

/** The file signature must match the declared content type: an HTML page
 * renamed `.png` is not an image and must never reach the bucket. */
function matchesImageSignature(
  body: Buffer,
  contentType: ItemImageContentType,
): boolean {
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

function tankSpecColumns(spec: TankSpecFields): {
  capacityLiters: number;
  shape: TankSpecFields['shape'];
  color: string;
  layers: number | null;
  heightMm: number | null;
  diameterMm: number | null;
  lengthMm: number | null;
  widthMm: number | null;
  weightKg: string | null;
  warrantyMonths: number | null;
} {
  return {
    capacityLiters: spec.capacityLiters,
    shape: spec.shape,
    color: spec.color,
    layers: spec.layers ?? null,
    heightMm: spec.heightMm ?? null,
    diameterMm: spec.diameterMm ?? null,
    lengthMm: spec.lengthMm ?? null,
    widthMm: spec.widthMm ?? null,
    weightKg: spec.weightKg ?? null,
    warrantyMonths: spec.warrantyMonths ?? null,
  };
}

/** The catalogue snapshot every consumer sees (resolve and the management
 * responses share it): the row, its unit's display name and its tank specs. */
export function toItemSnapshot(
  item: ItemWithRelations,
  imageUrl: string | null = null,
): ItemSnapshot {
  return {
    itemId: item.id,
    sku: item.sku,
    barcode: item.barcode,
    name: item.name,
    nameEn: item.nameEn,
    type: item.type,
    unitCode: item.unitCode,
    unitName: item.unit.name,
    allowNegative: item.allowNegative,
    minStockLevel: item.minStockLevel === null ? null : item.minStockLevel.toString(),
    groupCode: item.groupCode,
    categoryId: item.categoryId,
    imageKey: item.imageKey,
    imageUrl,
    isActive: item.isActive,
    version: item.version,
    tankSpec:
      item.tankSpec === null
        ? null
        : {
            itemId: item.tankSpec.itemId,
            capacityLiters: item.tankSpec.capacityLiters,
            shape: item.tankSpec.shape,
            color: item.tankSpec.color,
            // Absent optional columns stay absent on the wire, the way the
            // design declares them (`?`), instead of leaking `null`.
            ...(item.tankSpec.layers === null ? {} : { layers: item.tankSpec.layers }),
            ...(item.tankSpec.heightMm === null
              ? {}
              : { heightMm: item.tankSpec.heightMm }),
            ...(item.tankSpec.diameterMm === null
              ? {}
              : { diameterMm: item.tankSpec.diameterMm }),
            ...(item.tankSpec.lengthMm === null
              ? {}
              : { lengthMm: item.tankSpec.lengthMm }),
            ...(item.tankSpec.widthMm === null
              ? {}
              : { widthMm: item.tankSpec.widthMm }),
            ...(item.tankSpec.weightKg === null
              ? {}
              : { weightKg: item.tankSpec.weightKg.toString() }),
            ...(item.tankSpec.warrantyMonths === null
              ? {}
              : { warrantyMonths: item.tankSpec.warrantyMonths }),
          },
  };
}

function uniqueViolationReason(
  error: unknown,
): 'duplicate_sku' | 'duplicate_barcode' | null {
  const code = (error as { code?: unknown }).code;
  if (code !== 'P2002') {
    return null;
  }
  const target = String(
    (error as { meta?: { target?: unknown } }).meta?.target ?? '',
  );
  return target.includes('barcode') ? 'duplicate_barcode' : 'duplicate_sku';
}

/**
 * The item catalogue of docs/design/05-inventory.md (M2.2): create, edit,
 * archive, list and resolve.
 *
 * Three rules live here rather than in the database:
 *
 * 1. `allowNegative` defaults by TYPE — true for raw materials and
 *    consumables (fuel), false for finished and traded goods.
 * 2. `sku` and `unitCode` are immutable once the item has a movement: the
 *    ledger snapshots neither, and a renamed SKU would silently break every
 *    document that refers to it.
 * 3. Items are archived, never deleted — a movement or a reservation may
 *    point at them forever.
 *
 * Every write and its `inventory.item.changed` event commit in ONE
 * transaction through the outbox (docs/design/13-flows.md): sales and the
 * gateway never see a catalogue row that no event announced.
 */
export class ItemsService {
  private readonly prisma: DbClient;
  private readonly outbox: OutboxService;
  private readonly storage: ItemImageStorage;

  constructor(options: ItemsServiceOptions) {
    this.prisma = options.prisma;
    this.outbox = options.outbox;
    this.storage = options.storage ?? new DisabledItemImageStorage();
  }

  /** Records a storage failure without putting error text or keys in labels. */
  private recordImageStorageFailure(
    operation: 'put' | 'sign' | 'delete',
    error: unknown,
  ): void {
    itemImageStorageFailuresTotal.inc({
      operation,
      reason:
        error instanceof ItemImageStorageUnavailableError
          ? 'not_configured'
          : 'error',
    });
  }

  /** Signs an image key (or null); a signing failure never breaks a read. */
  private async imageUrlOf(imageKey: string | null): Promise<string | null> {
    if (imageKey === null) return null;
    try {
      return await this.storage.signedUrl(imageKey);
    } catch (error) {
      this.recordImageStorageFailure('sign', error);
      return null;
    }
  }

  private async snapshotOf(item: ItemWithRelations): Promise<ItemSnapshot> {
    return toItemSnapshot(item, await this.imageUrlOf(item.imageKey));
  }

  private async removeImage(imageKey: string | null): Promise<void> {
    if (imageKey === null) return;
    try {
      await this.storage.remove(imageKey);
    } catch (error) {
      // The item row already points at the new image (or none); a leftover
      // object is invisible to every client and must not fail the write.
      this.recordImageStorageFailure('delete', error);
    }
  }

  async create(
    message: ItemCreateMessage,
    ctx: RpcHandlerContext = {},
  ): Promise<ItemCreateResponse> {
    const unit = await this.prisma.unit.findUnique({
      where: { code: message.unitCode },
      select: { code: true },
    });
    if (unit === null) {
      return { ok: false, reason: 'unknown_unit' };
    }
    if (message.categoryId !== undefined) {
      const category = await this.prisma.itemCategory.findUnique({
        where: { id: message.categoryId },
        select: { id: true },
      });
      if (category === null) {
        return { ok: false, reason: 'unknown_category' };
      }
    }

    // Business default by type (the design's rule), unless the caller says
    // otherwise explicitly.
    const allowNegative =
      message.allowNegative ??
      (message.type === 'RAW_MATERIAL' || message.type === 'CONSUMABLE');

    let created: ItemWithRelations | undefined;
    try {
      await this.prisma.$transaction(async (tx) => {
        created = await tx.item.create({
          data: {
            sku: message.sku,
            ...(message.barcode === undefined ? {} : { barcode: message.barcode }),
            type: message.type,
            name: message.name,
            ...(message.nameEn === undefined ? {} : { nameEn: message.nameEn }),
            ...(message.description === undefined
              ? {}
              : { description: message.description }),
            ...(message.categoryId === undefined
              ? {}
              : { category: { connect: { id: message.categoryId } } }),
            unit: { connect: { code: message.unitCode } },
            ...(message.groupCode === undefined
              ? {}
              : { groupCode: message.groupCode }),
            ...(message.minStockLevel === undefined
              ? {}
              : { minStockLevel: message.minStockLevel }),
            allowNegative,
            ...(message.imageKey === undefined
              ? {}
              : { imageKey: message.imageKey }),
            createdBy: message.actor.userId,
            ...(message.tankSpec === undefined
              ? {}
              : { tankSpec: { create: tankSpecColumns(message.tankSpec) } }),
          },
          include: ITEM_INCLUDE,
        });
        await this.outbox.add(
          tx,
          makeEventEnvelope({
            type: INVENTORY_ITEM_CHANGED_EVENT,
            version: 1,
            producer: 'inventory',
            occurredAt: new Date().toISOString(),
            correlationId: ctx.correlationId ?? newEventId(),
            actor: { userId: message.actor.userId },
            data: {
              itemId: created.id,
              changeType: 'CREATED',
              sku: created.sku,
              name: created.name,
              type: created.type,
              unitCode: created.unitCode,
            },
          }),
          { aggregateType: 'Item', aggregateId: created.id },
        );
      });
    } catch (error) {
      const reason = uniqueViolationReason(error);
      if (reason !== null) {
        return { ok: false, reason };
      }
      throw error;
    }

    if (created === undefined) {
      throw new Error('items.create: the transaction produced no item');
    }
    return { ok: true, item: await this.snapshotOf(created) };
  }

  async update(
    message: ItemUpdateMessage,
    ctx: RpcHandlerContext = {},
  ): Promise<ItemUpdateResponse> {
    let outcome: ItemUpdateDecision;
    try {
      outcome = await this.prisma.$transaction(
        async (tx): Promise<ItemUpdateDecision> => {
          // The row is locked before it is decided on: the checks below must
          // read the truth at commit time, not at request time. The lock also
          // serialises against the movement engine — its INSERT takes a KEY
          // SHARE on this row for the foreign key, which FOR UPDATE excludes —
          // so a first movement cannot land between the immutability check
          // and the commit, and two concurrent updates with the same
          // expectedVersion cannot both pass.
          await tx.$queryRawUnsafe(
            `SELECT id FROM items WHERE id = $1::uuid FOR UPDATE`,
            message.itemId,
          );
          const item = await tx.item.findUnique({
            where: { id: message.itemId },
            include: { ...ITEM_INCLUDE, _count: { select: { movements: true } } },
          });
          if (item === null) {
            return { ok: false, reason: 'not_found' };
          }
          if (
            message.expectedVersion !== undefined &&
            message.expectedVersion !== item.version
          ) {
            return { ok: false, reason: 'version_conflict' };
          }

          // Rule 2: a SKU or unit that already fed the ledger stays.
          const hasMovements = item._count.movements > 0;
          if (
            hasMovements &&
            message.sku !== undefined &&
            message.sku !== item.sku
          ) {
            return { ok: false, reason: 'sku_immutable' };
          }
          if (
            hasMovements &&
            message.unitCode !== undefined &&
            message.unitCode !== item.unitCode
          ) {
            return { ok: false, reason: 'unit_immutable' };
          }

          if (message.unitCode !== undefined) {
            const unit = await tx.unit.findUnique({
              where: { code: message.unitCode },
              select: { code: true },
            });
            if (unit === null) {
              return { ok: false, reason: 'unknown_unit' };
            }
          }
          if (message.categoryId !== undefined && message.categoryId !== null) {
            const category = await tx.itemCategory.findUnique({
              where: { id: message.categoryId },
              select: { id: true },
            });
            if (category === null) {
              return { ok: false, reason: 'unknown_category' };
            }
          }

          // Tank specs belong to a FINISHED_GOOD and only to one.
          if (message.tankSpec === null && item.type === 'FINISHED_GOOD') {
            return { ok: false, reason: 'tank_spec_required' };
          }
          if (
            message.tankSpec !== undefined &&
            message.tankSpec !== null &&
            item.type !== 'FINISHED_GOOD'
          ) {
            return { ok: false, reason: 'tank_spec_not_allowed' };
          }

          const data: Prisma.ItemUpdateInput = {
            updatedBy: message.actor.userId,
            version: { increment: 1 },
          };
          if (message.sku !== undefined) data.sku = message.sku;
          if (message.barcode !== undefined) data.barcode = message.barcode;
          if (message.name !== undefined) data.name = message.name;
          if (message.nameEn !== undefined) data.nameEn = message.nameEn;
          if (message.description !== undefined) {
            data.description = message.description;
          }
          if (message.groupCode !== undefined) data.groupCode = message.groupCode;
          if (message.minStockLevel !== undefined) {
            data.minStockLevel = message.minStockLevel;
          }
          if (message.allowNegative !== undefined) {
            data.allowNegative = message.allowNegative;
          }
          if (message.imageKey !== undefined) data.imageKey = message.imageKey;
          if (message.categoryId !== undefined) {
            data.category =
              message.categoryId === null
                ? { disconnect: true }
                : { connect: { id: message.categoryId } };
          }
          if (message.unitCode !== undefined) {
            data.unit = { connect: { code: message.unitCode } };
          }

          if (message.tankSpec === null) {
            if (item.tankSpec !== null) {
              await tx.tankSpec.delete({ where: { itemId: item.id } });
            }
          } else if (message.tankSpec !== undefined) {
            const columns = tankSpecColumns(message.tankSpec);
            await tx.tankSpec.upsert({
              where: { itemId: item.id },
              create: { itemId: item.id, ...columns },
              update: columns,
            });
          }

          const updated = await tx.item.update({
            where: { id: item.id },
            data,
            include: ITEM_INCLUDE,
          });
          await this.outbox.add(
            tx,
            makeEventEnvelope({
              type: INVENTORY_ITEM_CHANGED_EVENT,
              version: 1,
              producer: 'inventory',
              occurredAt: new Date().toISOString(),
              correlationId: ctx.correlationId ?? newEventId(),
              actor: { userId: message.actor.userId },
              data: {
                itemId: updated.id,
                changeType: 'UPDATED',
                sku: updated.sku,
                name: updated.name,
                type: updated.type,
                unitCode: updated.unitCode,
              },
            }),
            { aggregateType: 'Item', aggregateId: updated.id },
          );
          return { ok: true, item: updated, previousImageKey: item.imageKey };
        },
      );
    } catch (error) {
      const reason = uniqueViolationReason(error);
      if (reason !== null) {
        return { ok: false, reason };
      }
      throw error;
    }

    if (outcome.ok) {
      if (
        outcome.previousImageKey !== null &&
        outcome.previousImageKey !== outcome.item.imageKey
      ) {
        await this.removeImage(outcome.previousImageKey);
      }
      return { ok: true, item: await this.snapshotOf(outcome.item) };
    }
    return { ok: false, reason: outcome.reason };
  }

  async archive(
    message: ItemArchiveMessage,
    ctx: RpcHandlerContext = {},
  ): Promise<ItemArchiveResponse> {
    // Fast path without a transaction: an already-archived item is the
    // desired end state, and repeating the call must not publish a second
    // event.
    const current = await this.prisma.item.findUnique({
      where: { id: message.itemId },
      include: ITEM_INCLUDE,
    });
    if (current === null) {
      return { ok: false, reason: 'not_found' };
    }
    if (!current.isActive) {
      return { ok: true, item: await this.snapshotOf(current) };
    }

    // Two concurrent archives must not both see an active row and publish
    // two ARCHIVED events: the one that gets the lock first archives and
    // publishes, the other re-reads an inactive row under the same lock and
    // answers the end state with no event (the redelivered-message case,
    // at speed).
    const archived: ItemWithRelations | null = await this.prisma.$transaction(
      async (tx) => {
        await tx.$queryRawUnsafe(
          `SELECT id FROM items WHERE id = $1::uuid FOR UPDATE`,
          message.itemId,
        );
        const item = await tx.item.findUnique({
          where: { id: message.itemId },
          include: ITEM_INCLUDE,
        });
        if (item === null) {
          return null; // deleted underneath the fast-path read
        }
        if (!item.isActive) {
          return item;
        }
        const updated = await tx.item.update({
          where: { id: item.id },
          data: {
            isActive: false,
            updatedBy: message.actor.userId,
            version: { increment: 1 },
          },
          include: ITEM_INCLUDE,
        });
        await this.outbox.add(
          tx,
          makeEventEnvelope({
            type: INVENTORY_ITEM_CHANGED_EVENT,
            version: 1,
            producer: 'inventory',
            occurredAt: new Date().toISOString(),
            correlationId: ctx.correlationId ?? newEventId(),
            actor: { userId: message.actor.userId },
            data: {
              itemId: updated.id,
              changeType: 'ARCHIVED',
              sku: updated.sku,
              name: updated.name,
              type: updated.type,
              unitCode: updated.unitCode,
            },
          }),
          { aggregateType: 'Item', aggregateId: updated.id },
        );
        return updated;
      },
    );

    if (archived === null) {
      return { ok: false, reason: 'not_found' };
    }
    return { ok: true, item: await this.snapshotOf(archived) };
  }

  /** The catalogue search: archived rows are hidden unless asked for, and
   * `search` is a case-insensitive containment over name, nameEn and SKU
   * (served by the pg_trgm index). */
  async list(message: ItemsListMessage): Promise<ItemsListResponse> {
    const where: Prisma.ItemWhereInput = {
      ...(message.includeArchived ? {} : { isActive: true }),
      ...(message.type === undefined ? {} : { type: message.type }),
      ...(message.categoryId === undefined
        ? {}
        : { categoryId: message.categoryId }),
      ...(message.groupCode === undefined
        ? {}
        : { groupCode: message.groupCode }),
      ...(message.search === undefined
        ? {}
        : {
            OR: [
              { name: { contains: message.search, mode: 'insensitive' } },
              { nameEn: { contains: message.search, mode: 'insensitive' } },
              { sku: { contains: message.search, mode: 'insensitive' } },
            ],
          }),
      ...(message.capacityLiters === undefined && message.color === undefined
        ? {}
        : {
            tankSpec: {
              ...(message.capacityLiters === undefined
                ? {}
                : { capacityLiters: message.capacityLiters }),
              ...(message.color === undefined ? {} : { color: message.color }),
            },
          }),
    };

    // Two independent reads: one round trip each, no transaction needed (a
    // page and a count may drift by a concurrent insert — acceptable for a
    // catalogue list).
    const [items, total] = await Promise.all([
      this.prisma.item.findMany({
        where,
        include: ITEM_INCLUDE,
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        take: message.limit,
        skip: message.offset,
      }),
      this.prisma.item.count({ where }),
    ]);

    return {
      ok: true,
      items: await Promise.all(
        items.map((item: ItemWithRelations) => this.snapshotOf(item)),
      ),
      total,
      limit: message.limit,
      offset: message.offset,
    };
  }

  /** The catalogue request of 12-events.md: procurement, production and sales
   * validate an item and receive its snapshot when they create a document. */
  async resolve(message: ItemResolveMessage): Promise<ItemResolveResponse> {
    const item = await this.prisma.item.findUnique({
      where: { id: message.itemId },
      include: ITEM_INCLUDE,
    });
    if (item === null) {
      return { ok: false, reason: 'not_found' };
    }
    if (!item.isActive) {
      return { ok: false, reason: 'archived' };
    }
    return { ok: true, item: await this.snapshotOf(item) };
  }

  /**
   * Stores one item image and returns its key + signed link. The key is
   * attached to an item by the normal create/update path (`imageKey`); an
   * upload that is never attached leaves an unreferenced object, which is
   * harmless and can be reaped by a later maintenance job.
   */
  async uploadImage(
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

    const key = `items/${newEventId()}.${IMAGE_EXTENSIONS[message.contentType]}`;
    try {
      await this.storage.put(key, body, message.contentType);
    } catch (error) {
      this.recordImageStorageFailure('put', error);
      return { ok: false, reason: 'service_unavailable' };
    }
    const imageUrl = await this.imageUrlOf(key);
    if (imageUrl === null) {
      await this.removeImage(key);
      return { ok: false, reason: 'service_unavailable' };
    }
    return { ok: true, image: { imageKey: key, imageUrl } };
  }

  /** Bulk image lookup for the customer catalog join (ADR-057). Unknown ids
   * are simply absent from the answer; an item without an image has nulls. */
  async images(message: ItemImagesMessage): Promise<ItemImagesResponse> {
    const rows = await this.prisma.item.findMany({
      where: { id: { in: message.itemIds } },
      select: { id: true, imageKey: true },
    });
    const images = await Promise.all(
      rows.map(async (row) => ({
        itemId: row.id,
        imageKey: row.imageKey,
        imageUrl: await this.imageUrlOf(row.imageKey),
      })),
    );
    return { ok: true, images };
  }
}
