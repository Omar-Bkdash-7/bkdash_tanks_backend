import type {
  CategoriesListMessage,
  CategoriesListResponse,
  CategoryCreateMessage,
  CategoryCreateResponse,
  CategoryDeleteMessage,
  CategoryDeleteResponse,
  CategorySnapshot,
  CategoryUpdateMessage,
  CategoryUpdateResponse,
  ItemImageUploadMessage,
  ItemImageUploadResponse,
} from '@bkdash/contracts';
import type { ItemType, Prisma } from '../generated/prisma/client.js';
import { removeStoredImage, signImageUrl, signImageUrlMap, storeUploadedImage } from './image-upload.js';
import { DisabledItemImageStorage, type ItemImageStorage } from './item-image.storage.js';

/** Structural surface the category service needs. */
type DbClient = Pick<Prisma.TransactionClient, 'itemCategory' | 'item' | '$queryRawUnsafe'> & {
  $transaction<R>(
    fn: (tx: Prisma.TransactionClient) => Promise<R>,
    options?: { maxWait?: number; timeout?: number },
  ): Promise<R>;
};

export interface CategoriesServiceOptions {
  prisma: DbClient;
  storage?: ItemImageStorage;
}

type CategoryRow = {
  id: string;
  name: string;
  nameEn: string | null;
  itemType: ItemType | null;
  sortOrder: number;
  isActive: boolean;
  sizes: number[];
  imageKey: string | null;
};

/** Capacities travel ascending and unique; a duplicate or out-of-order array
 * from an operator UI is canonicalized rather than rejected. */
function normalizeSizes(sizes: readonly number[]): number[] {
  return [...new Set(sizes)].sort((left, right) => left - right);
}

function toCategorySnapshot(row: CategoryRow, imageUrl: string | null): CategorySnapshot {
  return {
    categoryId: row.id,
    name: row.name,
    nameEn: row.nameEn,
    itemType: row.itemType,
    sortOrder: row.sortOrder,
    isActive: row.isActive,
    sizes: row.sizes,
    imageKey: row.imageKey,
    imageUrl,
  };
}

/**
 * Item categories of docs/design/05-inventory.md — the grouping behind the
 * catalogue filters and the UI pickers (M2.2), including the tank capacities
 * and picture the finished-product form offers.
 *
 * A category that items still reference is refused on delete (`category_in_use`)
 * instead of detaching them. An unused category is removed with its picture;
 * the row is held under a lock for the check so a concurrent item insert
 * cannot slip in. No event is published: the category is a display grouping,
 * and `inventory.item.changed` already carries the item rows sales and the
 * gateway mirror.
 */
export class CategoriesService {
  private readonly prisma: DbClient;
  private readonly storage: ItemImageStorage;

  constructor(options: CategoriesServiceOptions) {
    this.prisma = options.prisma;
    this.storage = options.storage ?? new DisabledItemImageStorage();
  }

  private async snapshotOf(row: CategoryRow): Promise<CategorySnapshot> {
    return toCategorySnapshot(row, await signImageUrl(this.storage, row.imageKey));
  }

  async create(message: CategoryCreateMessage): Promise<CategoryCreateResponse> {
    const row = await this.prisma.itemCategory.create({
      data: {
        name: message.name,
        ...(message.nameEn === undefined ? {} : { nameEn: message.nameEn }),
        ...(message.itemType === undefined ? {} : { itemType: message.itemType }),
        ...(message.sortOrder === undefined ? {} : { sortOrder: message.sortOrder }),
        sizes: normalizeSizes(message.sizes ?? []),
        imageKey: message.imageKey ?? null,
        createdBy: message.actor.userId,
      },
    });
    return { ok: true, category: await this.snapshotOf(row) };
  }

  async update(message: CategoryUpdateMessage): Promise<CategoryUpdateResponse> {
    const existing = await this.prisma.itemCategory.findUnique({
      where: { id: message.categoryId },
      select: { id: true, imageKey: true },
    });
    if (existing === null) {
      return { ok: false, reason: 'not_found' };
    }

    const data: Prisma.ItemCategoryUpdateInput = {
      updatedBy: message.actor.userId,
    };
    if (message.name !== undefined) data.name = message.name;
    if (message.nameEn !== undefined) data.nameEn = message.nameEn;
    if (message.itemType !== undefined) data.itemType = message.itemType;
    if (message.sortOrder !== undefined) data.sortOrder = message.sortOrder;
    if (message.isActive !== undefined) data.isActive = message.isActive;
    if (message.sizes !== undefined) data.sizes = normalizeSizes(message.sizes);
    if (message.imageKey !== undefined) data.imageKey = message.imageKey;

    const row = await this.prisma.itemCategory.update({
      where: { id: message.categoryId },
      data,
    });
    if (existing.imageKey !== null && existing.imageKey !== row.imageKey) {
      await removeStoredImage(this.storage, existing.imageKey);
    }
    return { ok: true, category: await this.snapshotOf(row) };
  }

  async remove(message: CategoryDeleteMessage): Promise<CategoryDeleteResponse> {
    const outcome = await this.prisma.$transaction(async (tx) => {
      // Lock the row so a concurrent item insert naming the category waits
      // for the check instead of landing between the count and the delete.
      await tx.$queryRawUnsafe(
        `SELECT id FROM item_categories WHERE id = $1::uuid FOR UPDATE`,
        message.categoryId,
      );
      const row = await tx.itemCategory.findUnique({
        where: { id: message.categoryId },
        select: { id: true, imageKey: true },
      });
      if (row === null) {
        return { kind: 'not_found' as const };
      }
      const inUse = await tx.item.count({
        where: { categoryId: message.categoryId },
      });
      if (inUse > 0) {
        return { kind: 'in_use' as const };
      }
      await tx.itemCategory.delete({ where: { id: message.categoryId } });
      return { kind: 'ok' as const, imageKey: row.imageKey };
    });

    if (outcome.kind === 'not_found') {
      return { ok: false, reason: 'not_found' };
    }
    if (outcome.kind === 'in_use') {
      return { ok: false, reason: 'category_in_use' };
    }
    await removeStoredImage(this.storage, outcome.imageKey);
    return { ok: true, categoryId: message.categoryId };
  }

  async list(message: CategoriesListMessage): Promise<CategoriesListResponse> {
    const where: Prisma.ItemCategoryWhereInput = message.includeInactive ? {} : { isActive: true };

    const [rows, total] = await Promise.all([
      this.prisma.itemCategory.findMany({
        where,
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        take: message.limit,
        skip: message.offset,
      }),
      this.prisma.itemCategory.count({ where }),
    ]);

    const imageUrls = await signImageUrlMap(
      this.storage,
      rows.flatMap((row) => (row.imageKey === null ? [] : [row.imageKey])),
    );
    return {
      ok: true,
      categories: rows.map((row) =>
        toCategorySnapshot(row, row.imageKey === null ? null : (imageUrls.get(row.imageKey) ?? null)),
      ),
      total,
      limit: message.limit,
      offset: message.offset,
    };
  }

  /**
   * Stores one category image and returns its key + signed link. The key is
   * attached by the normal create/update path (`imageKey`); an upload that is
   * never attached leaves an unreferenced object, which is harmless and can
   * be reaped by a later maintenance job.
   */
  async uploadImage(message: ItemImageUploadMessage): Promise<ItemImageUploadResponse> {
    return storeUploadedImage(this.storage, 'categories', message);
  }
}
