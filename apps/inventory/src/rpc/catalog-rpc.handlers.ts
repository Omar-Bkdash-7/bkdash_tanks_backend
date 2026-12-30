import {
  parseCategoriesListMessage,
  parseCategoryCreateMessage,
  parseCategoryDeleteMessage,
  parseCategoryUpdateMessage,
  parseItemArchiveMessage,
  parseItemCreateMessage,
  parseItemImageUploadMessage,
  parseItemImagesMessage,
  parseItemResolveMessage,
  parseItemUpdateMessage,
  parseItemsListMessage,
  parseUnitCreateMessage,
  parseUnitUpdateMessage,
  parseUnitsListMessage,
  type CategoriesListResponse,
  type CategoryCreateResponse,
  type CategoryDeleteResponse,
  type CategoryUpdateResponse,
  type ItemArchiveResponse,
  type ItemCreateResponse,
  type ItemImageUploadResponse,
  type ItemImagesResponse,
  type ItemResolveResponse,
  type ItemUpdateResponse,
  type ItemsListResponse,
  type UnitCreateResponse,
  type UnitUpdateResponse,
  type UnitsListResponse,
} from '@bkdash/contracts';
import type { RpcHandlerContext } from '@bkdash/messaging';
import type { CategoriesService } from '../catalog/categories.service.js';
import type { ItemsService } from '../catalog/items.service.js';
import type { UnitsService } from '../catalog/units.service.js';

/**
 * Parses one queue payload and delegates to the catalogue. Validation lives
 * in the contracts, the domain lives in the services; a malformed payload
 * throws a `ZodError` and the RpcServer answers `{ error }` (the auth
 * convention).
 *
 * The handlers are `async` on purpose: parsing throws synchronously for an
 * invalid payload, and an async body turns that into a REJECTION — the shape
 * the RpcServer's try/catch expects. A sync throw would escape the serve
 * callback's promise chain.
 *
 * Authorization is NOT decided here: `inventory:read` / `inventory:write`
 * are JWT claims the gateway checks (M2.11) before the message is sent, and
 * the service records the actor for the audit columns and the event.
 */
export class ItemsRpcHandlers {
  constructor(private readonly items: ItemsService) {}

  async handleCreate(raw: unknown, ctx: RpcHandlerContext = {}): Promise<ItemCreateResponse> {
    return this.items.create(parseItemCreateMessage(raw), ctx);
  }

  async handleUpdate(raw: unknown, ctx: RpcHandlerContext = {}): Promise<ItemUpdateResponse> {
    return this.items.update(parseItemUpdateMessage(raw), ctx);
  }

  async handleArchive(raw: unknown, ctx: RpcHandlerContext = {}): Promise<ItemArchiveResponse> {
    return this.items.archive(parseItemArchiveMessage(raw), ctx);
  }

  async handleList(raw: unknown): Promise<ItemsListResponse> {
    return this.items.list(parseItemsListMessage(raw));
  }

  async handleResolve(raw: unknown): Promise<ItemResolveResponse> {
    return this.items.resolve(parseItemResolveMessage(raw));
  }

  async handleImageUpload(raw: unknown): Promise<ItemImageUploadResponse> {
    return this.items.uploadImage(parseItemImageUploadMessage(raw));
  }

  async handleImages(raw: unknown): Promise<ItemImagesResponse> {
    return this.items.images(parseItemImagesMessage(raw));
  }
}

export class CategoriesRpcHandlers {
  constructor(private readonly categories: CategoriesService) {}

  async handleCreate(raw: unknown): Promise<CategoryCreateResponse> {
    return this.categories.create(parseCategoryCreateMessage(raw));
  }

  async handleUpdate(raw: unknown): Promise<CategoryUpdateResponse> {
    return this.categories.update(parseCategoryUpdateMessage(raw));
  }

  async handleDelete(raw: unknown): Promise<CategoryDeleteResponse> {
    return this.categories.remove(parseCategoryDeleteMessage(raw));
  }

  async handleList(raw: unknown): Promise<CategoriesListResponse> {
    return this.categories.list(parseCategoriesListMessage(raw));
  }

  async handleImageUpload(raw: unknown): Promise<ItemImageUploadResponse> {
    return this.categories.uploadImage(parseItemImageUploadMessage(raw));
  }
}

export class UnitsRpcHandlers {
  constructor(private readonly units: UnitsService) {}

  async handleList(raw: unknown): Promise<UnitsListResponse> {
    parseUnitsListMessage(raw);
    return this.units.list();
  }

  async handleCreate(raw: unknown): Promise<UnitCreateResponse> {
    return this.units.create(parseUnitCreateMessage(raw));
  }

  async handleUpdate(raw: unknown): Promise<UnitUpdateResponse> {
    return this.units.update(parseUnitUpdateMessage(raw));
  }
}
