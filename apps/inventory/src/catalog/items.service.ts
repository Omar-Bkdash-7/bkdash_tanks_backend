import {
  INVENTORY_ITEM_CHANGED_EVENT,
  makeEventEnvelope,
  newEventId,
  type ItemArchiveMessage,
  type ItemArchiveResponse,
  type ItemCreateMessage,
  type ItemCreateResponse,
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
import type { RpcHandlerContext } from '@bkdash/messaging';
import { OutboxService } from '@bkdash/outbox';
import type { Prisma } from '../generated/prisma/client.js';
import { removeStoredImage, signImageUrl, signImageUrlMap, storeUploadedImage } from './image-upload.js';
import { DisabledItemImageStorage, type ItemImageStorage } from './item-image.storage.js';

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
        | 'image_required'
        | 'version_conflict'
        | 'sku_immutable'
        | 'unit_immutable'
        | 'unknown_unit'
        | 'unknown_category'
        | 'unit_not_allowed'
        | 'category_not_allowed'
        | 'tank_spec_required'
        | 'tank_spec_not_allowed';
    };

/** What archive decided inside its transaction. */
type ItemArchiveOutcome = {
  item: ItemWithRelations;
  previousImageKey: string | null;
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
            ...(item.tankSpec.heightMm === null ? {} : { heightMm: item.tankSpec.heightMm }),
            ...(item.tankSpec.diameterMm === null ? {} : { diameterMm: item.tankSpec.diameterMm }),
            ...(item.tankSpec.lengthMm === null ? {} : { lengthMm: item.tankSpec.lengthMm }),
            ...(item.tankSpec.widthMm === null ? {} : { widthMm: item.tankSpec.widthMm }),
            ...(item.tankSpec.weightKg === null
              ? {}
              : { weightKg: item.tankSpec.weightKg.toString() }),
            ...(item.tankSpec.warrantyMonths === null
              ? {}
              : { warrantyMonths: item.tankSpec.warrantyMonths }),
          },
  };
}

function uniqueViolationReason(error: unknown): 'duplicate_sku' | 'duplicate_barcode' | null {
  const code = (error as { code?: unknown }).code;
  if (code !== 'P2002') {
    return null;
  }
  const target = String((error as { meta?: { target?: unknown } }).meta?.target ?? '');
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

  /** Signs an image key (or null); a signing failure never breaks a read. */
  private imageUrlOf(imageKey: string | null): Promise<string | null> {
    return signImageUrl(this.storage, imageKey);
  }

  private async snapshotOf(item: ItemWithRelations): Promise<ItemSnapshot> {
    return toItemSnapshot(item, await this.imageUrlOf(item.imageKey));
  }

  private removeImage(imageKey: string | null): Promise<void> {
    // The item row already points at the replacement image; a leftover
    // object is invisible to every client and must not fail the write.
    return removeStoredImage(this.storage, imageKey);
  }

  async create(
    message: ItemCreateMessage,
    ctx: RpcHandlerContext = {},
  ): Promise<ItemCreateResponse> {
    const unit = await this.prisma.unit.findUnique({
      where: { code: message.unitCode },
      select: { code: true, itemTypes: true },
    });
    if (unit === null) {
      return { ok: false, reason: 'unknown_unit' };
    }
    if (unit.itemTypes.length > 0 && !unit.itemTypes.includes(message.type)) {
      return { ok: false, reason: 'unit_not_allowed' };
    }
    if (message.categoryId !== undefined) {
      const category = await this.prisma.itemCategory.findUnique({
        where: { id: message.categoryId },
        select: { id: true, itemType: true },
      });
      if (category === null) {
        return { ok: false, reason: 'unknown_category' };
      }
      if (category.itemType !== null && category.itemType !== message.type) {
        return { ok: false, reason: 'category_not_allowed' };
      }
    }

    // Business default by type (the design's rule), unless the caller says
    // otherwise explicitly.
    const allowNegative =
      message.allowNegative ?? (message.type === 'RAW_MATERIAL' || message.type === 'CONSUMABLE');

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
            ...(message.description === undefined ? {} : { description: message.description }),
            ...(message.categoryId === undefined
              ? {}
              : { category: { connect: { id: message.categoryId } } }),
            unit: { connect: { code: message.unitCode } },
            ...(message.groupCode === undefined ? {} : { groupCode: message.groupCode }),
            ...(message.minStockLevel === undefined
              ? {}
              : { minStockLevel: message.minStockLevel }),
            allowNegative,
            imageKey: message.imageKey,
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
      outcome = await this.prisma.$transaction(async (tx): Promise<ItemUpdateDecision> => {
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
        // A legacy row created before the image rule can only be saved when
        // this update supplies an image; other fields cannot be edited alone.
        if (item.imageKey === null && message.imageKey === undefined) {
          return { ok: false, reason: 'image_required' };
        }
        if (message.expectedVersion !== undefined && message.expectedVersion !== item.version) {
          return { ok: false, reason: 'version_conflict' };
        }

        // Rule 2: a SKU or unit that already fed the ledger stays.
        const hasMovements = item._count.movements > 0;
        if (hasMovements && message.sku !== undefined && message.sku !== item.sku) {
          return { ok: false, reason: 'sku_immutable' };
        }
        if (hasMovements && message.unitCode !== undefined && message.unitCode !== item.unitCode) {
          return { ok: false, reason: 'unit_immutable' };
        }

        if (message.unitCode !== undefined) {
          const unit = await tx.unit.findUnique({
            where: { code: message.unitCode },
            select: { code: true, itemTypes: true },
          });
          if (unit === null) {
            return { ok: false, reason: 'unknown_unit' };
          }
          if (unit.itemTypes.length > 0 && !unit.itemTypes.includes(item.type)) {
            return { ok: false, reason: 'unit_not_allowed' };
          }
        }
        if (message.categoryId !== undefined && message.categoryId !== null) {
          const category = await tx.itemCategory.findUnique({
            where: { id: message.categoryId },
            select: { id: true, itemType: true },
          });
          if (category === null) {
            return { ok: false, reason: 'unknown_category' };
          }
          if (category.itemType !== null && category.itemType !== item.type) {
            return { ok: false, reason: 'category_not_allowed' };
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
      });
    } catch (error) {
      const reason = uniqueViolationReason(error);
      if (reason !== null) {
        return { ok: false, reason };
      }
      throw error;
    }

    if (outcome.ok) {
      if (outcome.previousImageKey !== null && outcome.previousImageKey !== outcome.item.imageKey) {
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
    const archived: ItemArchiveOutcome | null = await this.prisma.$transaction(async (tx) => {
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
        return { item, previousImageKey: null };
      }
      const updated = await tx.item.update({
        where: { id: item.id },
        data: {
          isActive: false,
          // Archiving removes the item from the catalogue, so its picture is
          // cleared in the same commit; the stored object is deleted after
          // commit like an update's replaced image.
          imageKey: null,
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
      return { item: updated, previousImageKey: item.imageKey };
    });

    if (archived === null) {
      return { ok: false, reason: 'not_found' };
    }
    // An already-archived row has no picture; a fresh archive deletes the
    // object the commit just unreferenced (best-effort, like an update).
    await this.removeImage(archived.previousImageKey);
    return { ok: true, item: await this.snapshotOf(archived.item) };
  }

  /** The catalogue search: archived rows are hidden unless asked for, and
   * `search` is a case-insensitive containment over name, nameEn and SKU
   * (served by the pg_trgm index). */
  async list(message: ItemsListMessage): Promise<ItemsListResponse> {
    const where: Prisma.ItemWhereInput = {
      ...(message.includeArchived ? {} : { isActive: true }),
      ...(message.type === undefined ? {} : { type: message.type }),
      ...(message.categoryId === undefined ? {} : { categoryId: message.categoryId }),
      ...(message.groupCode === undefined ? {} : { groupCode: message.groupCode }),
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

    const imageUrls = await signImageUrlMap(
      this.storage,
      items.flatMap((item: ItemWithRelations) => (item.imageKey === null ? [] : [item.imageKey])),
    );
    return {
      ok: true,
      items: items.map((item: ItemWithRelations) =>
        toItemSnapshot(item, item.imageKey === null ? null : (imageUrls.get(item.imageKey) ?? null)),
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
  async uploadImage(message: ItemImageUploadMessage): Promise<ItemImageUploadResponse> {
    return storeUploadedImage(this.storage, 'items', message);
  }

  /** Bulk image lookup for the customer catalog join (ADR-057). Unknown ids
   * are simply absent from the answer; an item without an image has nulls. */
  async images(message: ItemImagesMessage): Promise<ItemImagesResponse> {
    const rows = await this.prisma.item.findMany({
      where: { id: { in: message.itemIds } },
      select: { id: true, imageKey: true },
    });
    const imageUrls = await signImageUrlMap(
      this.storage,
      rows.flatMap((row) => (row.imageKey === null ? [] : [row.imageKey])),
    );
    const images = rows.map((row) => ({
      itemId: row.id,
      imageKey: row.imageKey,
      imageUrl: row.imageKey === null ? null : (imageUrls.get(row.imageKey) ?? null),
    }));
    return { ok: true, images };
  }
}
