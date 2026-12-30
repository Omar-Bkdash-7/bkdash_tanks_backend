import { z } from 'zod';
import { decodeCursor, encodeCursor } from './cursor.js';

/**
 * The inventory RPCs of docs/tasks/m2.md M2.2 and docs/design/12-events.md:
 * item and category management (`inventory.items.create`,
 * `inventory.items.update`, `inventory.items.archive`,
 * `inventory.items.list`, `inventory.categories.create`,
 * `inventory.categories.update`, `inventory.categories.list`) and the
 * catalogue request (`inventory.items.resolve`, consumed by procurement,
 * production and sales when they create a document).
 *
 * Same conventions as the auth contracts: the message name IS the queue name,
 * messages are plain validated payloads (not envelopes), every schema is
 * `.strict()` so an unknown field is a contract violation, and a typed
 * failure (`{ ok: false, reason }`) is a business answer rather than a
 * transport error.
 *
 * Quantities and weights travel as decimal STRINGS (`minStockLevel`,
 * `weightKg`) — JSON numbers are IEEE-754 doubles and the columns are
 * dec(18,3)/dec(10,2); the same rule the rest of the catalog follows.
 */

/** Queue names — the message name IS the queue name (RPC convention). */
export const INVENTORY_ITEMS_CREATE_RPC = 'inventory.items.create';
export const INVENTORY_ITEMS_UPDATE_RPC = 'inventory.items.update';
export const INVENTORY_ITEMS_ARCHIVE_RPC = 'inventory.items.archive';
export const INVENTORY_ITEMS_LIST_RPC = 'inventory.items.list';
export const INVENTORY_ITEMS_RESOLVE_RPC = 'inventory.items.resolve';
export const INVENTORY_ITEMS_IMAGES_UPLOAD_RPC = 'inventory.items.images.upload';
export const INVENTORY_ITEMS_IMAGES_RPC = 'inventory.items.images';
export const INVENTORY_CATEGORIES_CREATE_RPC = 'inventory.categories.create';
export const INVENTORY_CATEGORIES_UPDATE_RPC = 'inventory.categories.update';
export const INVENTORY_CATEGORIES_DELETE_RPC = 'inventory.categories.delete';
export const INVENTORY_CATEGORIES_LIST_RPC = 'inventory.categories.list';
export const INVENTORY_CATEGORIES_IMAGES_UPLOAD_RPC = 'inventory.categories.images.upload';

/** `items.type` (docs/design/05-inventory.md). */
export const itemTypeSchema = z.enum([
  'RAW_MATERIAL',
  'CONSUMABLE',
  'FINISHED_GOOD',
  'TRADED_GOOD',
]);
export type ContractItemType = z.infer<typeof itemTypeSchema>;

/**
 * A unit code as clients send it, in a body or a URL path: trimmed,
 * upper-cased and limited to URL-safe characters so `/v1/units/kg` resolves
 * the same unit as `KG`. Snapshots carry the stored (upper-case) code.
 */
export const unitCodeSchema = z
  .string()
  .trim()
  .min(1)
  .max(10)
  .regex(/^[A-Za-z0-9._-]+$/, 'must be letters, digits, dot, dash or underscore')
  .transform((value) => value.toUpperCase());

/** `tank_specs.shape`. */
export const tankShapeSchema = z.enum([
  'VERTICAL_CYLINDER',
  'HORIZONTAL_CYLINDER',
  'RECTANGULAR',
  'CONICAL',
  'OTHER',
]);
export type ContractTankShape = z.infer<typeof tankShapeSchema>;

/** Who performs the call — recorded as `createdBy`/`updatedBy`, never trusted
 * for authorization inside the service (the gateway guards the route). */
const actorField = z.object({ userId: z.uuid() }).strict();

/** dec(18,3) on the wire: non-negative, at most three fraction digits. */
const quantity3Schema = z
  .string()
  .regex(/^\d{1,15}(\.\d{1,3})?$/, 'must be a non-negative decimal with at most 3 fraction digits');

/** dec(10,2) on the wire: non-negative, at most two fraction digits. */
const weight2Schema = z
  .string()
  .regex(/^\d{1,8}(\.\d{1,2})?$/, 'must be a non-negative decimal with at most 2 fraction digits');

/** `tank_specs` columns other than the item link (1:1 with a FINISHED_GOOD). */
export const tankSpecFieldsSchema = z
  .object({
    capacityLiters: z.number().int().min(1).max(1_000_000),
    shape: tankShapeSchema,
    color: z.string().trim().min(1).max(30),
    /** 1 to 3 walls, per the design (smallint). */
    layers: z.number().int().min(1).max(3).optional(),
    heightMm: z.number().int().min(1).max(100_000).optional(),
    diameterMm: z.number().int().min(1).max(100_000).optional(),
    lengthMm: z.number().int().min(1).max(100_000).optional(),
    widthMm: z.number().int().min(1).max(100_000).optional(),
    weightKg: weight2Schema.optional(),
    warrantyMonths: z.number().int().min(0).max(600).optional(),
  })
  .strict();

export type TankSpecFields = z.infer<typeof tankSpecFieldsSchema>;

/**
 * Keys handed out by `POST /v1/items/images`. Constraining the prefix keeps a
 * client from attaching (and later deleting) a category image or an arbitrary
 * object key through the item image field.
 */
const itemImageKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^items\//, 'must be an item image key');

/**
 * Keys handed out by `POST /v1/categories/images`.
 */
const categoryImageKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^categories\//, 'must be a category image key');

/** The catalogue snapshot every consumer receives — `resolve` and the
 * item-management responses share it, so a caller needs one shape. */
export const itemSnapshotSchema = z
  .object({
    itemId: z.uuid(),
    sku: z.string().min(1).max(40),
    barcode: z.string().max(64).nullable(),
    name: z.string().min(1).max(160),
    nameEn: z.string().max(160).nullable(),
    type: itemTypeSchema,
    unitCode: z.string().min(1).max(10),
    unitName: z.string().min(1).max(40),
    allowNegative: z.boolean(),
    minStockLevel: z.string().nullable(),
    groupCode: z.string().max(40).nullable(),
    categoryId: z.uuid().nullable(),
    /**
     * Key of the stored image (in the object store), when the item has one.
     * Optional so snapshots published before item images existed still parse.
     */
    imageKey: z.string().min(1).max(200).nullable().optional(),
    /**
     * A short-lived signed URL to read the image, or null without a storage.
     * Optional for the same backward-compatibility reason as `imageKey`.
     */
    imageUrl: z.url().nullable().optional(),
    isActive: z.boolean(),
    version: z.number().int().min(1),
    tankSpec: tankSpecFieldsSchema.extend({ itemId: z.uuid() }).nullable(),
  })
  .strict();

export type ItemSnapshot = z.infer<typeof itemSnapshotSchema>;

/* ─── items.create ──────────────────────────────────────────────────────────
 *
 * `allowNegative` is omitted on purpose in most calls: the business default
 * of docs/design/05-inventory.md (true for raw materials and consumables,
 * false for finished and traded goods) is derived from `type` by the
 * service, not restated by every caller.
 */
export const itemCreateMessageSchema = z
  .object({
    actor: actorField,
    sku: z
      .string()
      .trim()
      .min(1)
      .max(40)
      .regex(/^[A-Za-z0-9._-]+$/, 'must be letters, digits, dot, dash or underscore'),
    barcode: z.string().trim().min(1).max(64).optional(),
    type: itemTypeSchema,
    name: z.string().trim().min(1).max(160),
    nameEn: z.string().trim().min(1).max(160).optional(),
    description: z.string().trim().max(4_000).optional(),
    categoryId: z.uuid().optional(),
    unitCode: unitCodeSchema,
    groupCode: z.string().trim().min(1).max(40).optional(),
    minStockLevel: quantity3Schema.optional(),
    allowNegative: z.boolean().optional(),
    /** Every item has an image: upload it first with `items.images.upload`. */
    imageKey: itemImageKeySchema,
    tankSpec: tankSpecFieldsSchema.optional(),
  })
  .strict()
  .refine(
    (message) => message.type !== 'FINISHED_GOOD' || message.tankSpec !== undefined,
    'a FINISHED_GOOD is a tank: tankSpec is required',
  )
  .refine(
    (message) => message.type === 'FINISHED_GOOD' || message.tankSpec === undefined,
    'tankSpec applies to FINISHED_GOOD items only',
  );

export type ItemCreateMessage = z.infer<typeof itemCreateMessageSchema>;

export const itemCreateResponseSchema = z.union([
  z.object({ ok: z.literal(true), item: itemSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'duplicate_sku',
        'duplicate_barcode',
        'unknown_unit',
        'unknown_category',
        'unit_not_allowed',
        'category_not_allowed',
      ]),
    })
    .strict(),
]);

export type ItemCreateResponse = z.infer<typeof itemCreateResponseSchema>;

/* ─── items.update ──────────────────────────────────────────────────────────
 *
 * Every field is optional; absent means unchanged. Nullable fields can be
 * cleared with `null`, except `imageKey`: every item must keep an image, so
 * it can be replaced but never cleared. A legacy item with no image must
 * supply `imageKey` on its next update. `sku` and `unitCode` are immutable
 * once the item has a movement (docs/design/05-inventory.md) — the service
 * answers `sku_immutable` / `unit_immutable` instead of rewriting history.
 * `type` is not editable: changing an item between a tank and a material
 * would orphan its specs.
 */
export const itemUpdateMessageSchema = z
  .object({
    actor: actorField,
    itemId: z.uuid(),
    /** Optimistic lock: refuse when the row moved since it was read. */
    expectedVersion: z.number().int().min(1).optional(),
    sku: z
      .string()
      .trim()
      .min(1)
      .max(40)
      .regex(/^[A-Za-z0-9._-]+$/, 'must be letters, digits, dot, dash or underscore')
      .optional(),
    barcode: z.string().trim().min(1).max(64).nullable().optional(),
    name: z.string().trim().min(1).max(160).optional(),
    nameEn: z.string().trim().min(1).max(160).nullable().optional(),
    description: z.string().trim().max(4_000).nullable().optional(),
    categoryId: z.uuid().nullable().optional(),
    unitCode: unitCodeSchema.optional(),
    groupCode: z.string().trim().min(1).max(40).nullable().optional(),
    minStockLevel: quantity3Schema.nullable().optional(),
    allowNegative: z.boolean().optional(),
    imageKey: itemImageKeySchema.optional(),
    /** `null` removes the specs (refused for a FINISHED_GOOD). */
    tankSpec: tankSpecFieldsSchema.nullable().optional(),
  })
  .strict();

export type ItemUpdateMessage = z.infer<typeof itemUpdateMessageSchema>;

export const itemUpdateResponseSchema = z.union([
  z.object({ ok: z.literal(true), item: itemSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'not_found',
        'image_required',
        'sku_immutable',
        'unit_immutable',
        'duplicate_sku',
        'duplicate_barcode',
        'unknown_unit',
        'unknown_category',
        'unit_not_allowed',
        'category_not_allowed',
        'version_conflict',
        'tank_spec_required',
        'tank_spec_not_allowed',
      ]),
    })
    .strict(),
]);

export type ItemUpdateResponse = z.infer<typeof itemUpdateResponseSchema>;

/* ─── items.archive ─────────────────────────────────────────────────────── */

export const itemArchiveMessageSchema = z.object({ actor: actorField, itemId: z.uuid() }).strict();

export type ItemArchiveMessage = z.infer<typeof itemArchiveMessageSchema>;

/** Idempotent: archiving an archived item answers `{ ok: true }` without a
 * second event. */
export const itemArchiveResponseSchema = z.union([
  z.object({ ok: z.literal(true), item: itemSnapshotSchema }).strict(),
  z.object({ ok: z.literal(false), reason: z.literal('not_found') }).strict(),
]);

export type ItemArchiveResponse = z.infer<typeof itemArchiveResponseSchema>;

/* ─── items.list ────────────────────────────────────────────────────────── */

/** The filters of the catalogue screen (docs/design/05-inventory.md): type,
 * category, product family, and the tank facets capacity and color. `search`
 * matches the Arabic name, the English name or the SKU through the pg_trgm
 * index. */
export const itemsListMessageSchema = z
  .object({
    search: z.string().trim().min(1).max(120).optional(),
    type: itemTypeSchema.optional(),
    categoryId: z.uuid().optional(),
    groupCode: z.string().trim().min(1).max(40).optional(),
    capacityLiters: z.number().int().min(1).max(1_000_000).optional(),
    color: z.string().trim().min(1).max(30).optional(),
    includeArchived: z.boolean().default(false),
    limit: z.number().int().min(1).max(100).default(20),
    offset: z.number().int().min(0).default(0),
  })
  .strict();

export type ItemsListMessage = z.infer<typeof itemsListMessageSchema>;

export const itemsListResponseSchema = z
  .object({
    ok: z.literal(true),
    items: z.array(itemSnapshotSchema),
    total: z.number().int().min(0),
    limit: z.number().int().min(1).max(100),
    offset: z.number().int().min(0),
  })
  .strict();

export type ItemsListResponse = z.infer<typeof itemsListResponseSchema>;

/* ─── items.resolve ─────────────────────────────────────────────────────── */

export const itemResolveMessageSchema = z.object({ itemId: z.uuid() }).strict();

export type ItemResolveMessage = z.infer<typeof itemResolveMessageSchema>;

/** `archived` is its own reason so a caller can say "this item was removed"
 * instead of "no such item" (the M2.2 verify item). */
export const itemResolveResponseSchema = z.union([
  z.object({ ok: z.literal(true), item: itemSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'archived']),
    })
    .strict(),
]);

export type ItemResolveResponse = z.infer<typeof itemResolveResponseSchema>;

/* ─── item images ─────────────────────────────────────────────────────────
 *
 * `imageKey` on an item is the key in the object store (MinIO, S3 API); the
 * bytes are uploaded separately and then attached to the item through
 * `items.create` / `items.update`. Every item must have an image, so an
 * update can replace `imageKey` but cannot clear it.
 *
 * The upload travels as JSON base64 (the gateway's whole contract is JSON).
 * Item snapshots carry `imageUrl`: a short-lived presigned GET link, never a
 * public bucket, so the object store stays private.
 */
export const ITEM_IMAGE_CONTENT_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export const itemImageContentTypeSchema = z.enum(ITEM_IMAGE_CONTENT_TYPES);
export type ItemImageContentType = z.infer<typeof itemImageContentTypeSchema>;

/** The largest image the service accepts (decoded bytes). */
export const ITEM_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
/** The base64 length of a full-size image (the JSON transport limit). */
export const ITEM_IMAGE_MAX_BASE64_LENGTH = Math.ceil(ITEM_IMAGE_MAX_BYTES / 3) * 4;

/** A stored image: its key and the signed URL that currently reads it. */
export const itemImageSchema = z
  .object({
    imageKey: z.string().min(1).max(200),
    imageUrl: z.url(),
  })
  .strict();

export type ItemImage = z.infer<typeof itemImageSchema>;

export const itemImageUploadMessageSchema = z
  .object({
    actor: actorField,
    contentType: itemImageContentTypeSchema,
    dataBase64: z
      .string()
      .min(1)
      .max(ITEM_IMAGE_MAX_BASE64_LENGTH)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/, 'must be base64'),
  })
  .strict();

export type ItemImageUploadMessage = z.infer<typeof itemImageUploadMessageSchema>;

export const itemImageUploadResponseSchema = z.union([
  z.object({ ok: z.literal(true), image: itemImageSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['invalid_body', 'service_unavailable']),
    })
    .strict(),
]);

export type ItemImageUploadResponse = z.infer<typeof itemImageUploadResponseSchema>;

/** One item's image in the bulk answer used by the customer catalog join. */
export const itemImageEntrySchema = z
  .object({
    itemId: z.uuid(),
    imageKey: z.string().min(1).max(200).nullable(),
    imageUrl: z.url().nullable(),
  })
  .strict();

export type ItemImageEntry = z.infer<typeof itemImageEntrySchema>;

export const itemImagesMessageSchema = z
  .object({ itemIds: z.array(z.uuid()).min(1).max(500) })
  .strict();

export type ItemImagesMessage = z.infer<typeof itemImagesMessageSchema>;

export const itemImagesResponseSchema = z
  .object({ ok: z.literal(true), images: z.array(itemImageEntrySchema) })
  .strict();

export type ItemImagesResponse = z.infer<typeof itemImagesResponseSchema>;

export function parseItemImageUploadMessage(value: unknown): ItemImageUploadMessage {
  return itemImageUploadMessageSchema.parse(value);
}

export function parseItemImagesMessage(value: unknown): ItemImagesMessage {
  return itemImagesMessageSchema.parse(value);
}

/* ─── categories ────────────────────────────────────────────────────────── */

/** Tank capacities (liters) a category offers in the finished-product form. */
export const categorySizesSchema = z.array(z.number().int().min(1).max(1_000_000)).max(100);

export type CategorySizes = z.infer<typeof categorySizesSchema>;

export const categorySnapshotSchema = z
  .object({
    categoryId: z.uuid(),
    name: z.string().min(1).max(80),
    nameEn: z.string().max(80).nullable(),
    /** The item kind this category is offered for; null/absent = every kind. */
    itemType: itemTypeSchema.nullable().optional(),
    sortOrder: z.number().int(),
    isActive: z.boolean(),
    sizes: categorySizesSchema.optional(),
    imageKey: z.string().min(1).max(200).nullable().optional(),
    imageUrl: z.url().nullable().optional(),
  })
  .strict();

export type CategorySnapshot = z.infer<typeof categorySnapshotSchema>;

export const categoryCreateMessageSchema = z
  .object({
    actor: actorField,
    name: z.string().trim().min(1).max(80),
    nameEn: z.string().trim().min(1).max(80).optional(),
    itemType: itemTypeSchema.nullable().optional(),
    sortOrder: z.number().int().min(-1_000).max(1_000).optional(),
    sizes: categorySizesSchema.optional(),
    imageKey: categoryImageKeySchema.optional(),
  })
  .strict();

export type CategoryCreateMessage = z.infer<typeof categoryCreateMessageSchema>;

export const categoryCreateResponseSchema = z
  .object({ ok: z.literal(true), category: categorySnapshotSchema })
  .strict();

export type CategoryCreateResponse = z.infer<typeof categoryCreateResponseSchema>;

export const categoryUpdateMessageSchema = z
  .object({
    actor: actorField,
    categoryId: z.uuid(),
    name: z.string().trim().min(1).max(80).optional(),
    nameEn: z.string().trim().min(1).max(80).nullable().optional(),
    itemType: itemTypeSchema.nullable().optional(),
    sortOrder: z.number().int().min(-1_000).max(1_000).optional(),
    isActive: z.boolean().optional(),
    sizes: categorySizesSchema.optional(),
    imageKey: categoryImageKeySchema.nullable().optional(),
  })
  .strict();

export type CategoryUpdateMessage = z.infer<typeof categoryUpdateMessageSchema>;

export const categoryUpdateResponseSchema = z.union([
  z.object({ ok: z.literal(true), category: categorySnapshotSchema }).strict(),
  z.object({ ok: z.literal(false), reason: z.literal('not_found') }).strict(),
]);

export type CategoryUpdateResponse = z.infer<typeof categoryUpdateResponseSchema>;

export const categoryDeleteMessageSchema = z
  .object({ actor: actorField, categoryId: z.uuid() })
  .strict();

export type CategoryDeleteMessage = z.infer<typeof categoryDeleteMessageSchema>;

export const categoryDeleteResponseSchema = z.union([
  z.object({ ok: z.literal(true), categoryId: z.uuid() }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'category_in_use']),
    })
    .strict(),
]);

export type CategoryDeleteResponse = z.infer<typeof categoryDeleteResponseSchema>;

export const categoriesListMessageSchema = z
  .object({
    includeInactive: z.boolean().default(false),
    limit: z.number().int().min(1).max(100).default(50),
    offset: z.number().int().min(0).default(0),
  })
  .strict();

export type CategoriesListMessage = z.infer<typeof categoriesListMessageSchema>;

export const categoriesListResponseSchema = z
  .object({
    ok: z.literal(true),
    categories: z.array(categorySnapshotSchema),
    total: z.number().int().min(0),
    limit: z.number().int().min(1).max(100),
    offset: z.number().int().min(0),
  })
  .strict();

export type CategoriesListResponse = z.infer<typeof categoriesListResponseSchema>;

/* ─── units ────────────────────────────────────────────────────────────────
 *
 * The seeded measurement units (05-inventory.md). An item names one, and the
 * go-live import (M7.5) has to check a CSV's unit column against this list
 * before it writes anything — which is why the catalogue is readable.
 */

export const INVENTORY_UNITS_LIST_RPC = 'inventory.units.list';
export const INVENTORY_UNITS_CREATE_RPC = 'inventory.units.create';
export const INVENTORY_UNITS_UPDATE_RPC = 'inventory.units.update';

/** `units.kind` (docs/design/05-inventory.md). */
export const unitKindSchema = z.enum(['WEIGHT', 'VOLUME', 'COUNT', 'LENGTH']);
export type ContractUnitKind = z.infer<typeof unitKindSchema>;

export const unitSnapshotSchema = z
  .object({
    code: z.string().min(1).max(10),
    name: z.string().min(1).max(40),
    nameEn: z.string().max(40).nullable(),
    kind: unitKindSchema,
    /** Item kinds the unit is offered for; empty = every kind. */
    itemTypes: z.array(itemTypeSchema),
  })
  .strict();

export type UnitSnapshot = z.infer<typeof unitSnapshotSchema>;

export const unitsListMessageSchema = z.object({}).strict();
export type UnitsListMessage = z.infer<typeof unitsListMessageSchema>;

export const unitsListResponseSchema = z
  .object({
    ok: z.literal(true),
    units: z.array(unitSnapshotSchema),
  })
  .strict();

export type UnitsListResponse = z.infer<typeof unitsListResponseSchema>;

export const unitCreateMessageSchema = z
  .object({
    actor: actorField,
    code: unitCodeSchema,
    name: z.string().trim().min(1).max(40),
    nameEn: z.string().trim().min(1).max(40).optional(),
    kind: unitKindSchema,
    itemTypes: z.array(itemTypeSchema).max(4).optional(),
  })
  .strict();

export type UnitCreateMessage = z.infer<typeof unitCreateMessageSchema>;

export const unitCreateResponseSchema = z.union([
  z.object({ ok: z.literal(true), unit: unitSnapshotSchema }).strict(),
  z.object({ ok: z.literal(false), reason: z.literal('duplicate_code') }).strict(),
]);
export type UnitCreateResponse = z.infer<typeof unitCreateResponseSchema>;

export const unitUpdateMessageSchema = z
  .object({
    actor: actorField,
    code: unitCodeSchema,
    name: z.string().trim().min(1).max(40).optional(),
    nameEn: z.string().trim().min(1).max(40).nullable().optional(),
    kind: unitKindSchema.optional(),
    itemTypes: z.array(itemTypeSchema).max(4).optional(),
  })
  .strict();

export type UnitUpdateMessage = z.infer<typeof unitUpdateMessageSchema>;

export const unitUpdateResponseSchema = z.union([
  z.object({ ok: z.literal(true), unit: unitSnapshotSchema }).strict(),
  z.object({ ok: z.literal(false), reason: z.literal('not_found') }).strict(),
]);
export type UnitUpdateResponse = z.infer<typeof unitUpdateResponseSchema>;

export function parseUnitsListMessage(value: unknown): UnitsListMessage {
  return unitsListMessageSchema.parse(value);
}

export function parseUnitCreateMessage(value: unknown): UnitCreateMessage {
  return unitCreateMessageSchema.parse(value);
}

export function parseUnitUpdateMessage(value: unknown): UnitUpdateMessage {
  return unitUpdateMessageSchema.parse(value);
}

/* ─── stock adjustments (M2.4) ──────────────────────────────────────────────
 *
 * The correction document of docs/design/05-inventory.md ("stock_adjustments",
 * 13-flows.md flow 5): an OPENING (go-live), STOCKTAKE (physical count) or
 * MANUAL (direct difference) document that stays DRAFT until it is confirmed.
 * Confirming captures the system balance per line (`systemQty`), takes or
 * computes the difference (`deltaQty`) and generates OPENING or ADJUSTMENT
 * movements through the stock engine — all-or-nothing with the status flip.
 *
 * Decimals travel as strings (quantities dec(18,3), unit costs dec(18,6)),
 * business dates as `YYYY-MM-DD`, timestamps as ISO-8601 UTC
 * (02-conventions.md). Permission `inventory:adjust` is a JWT claim the
 * gateway checks before the message is sent (M2.11); the service records the
 * actor for the audit columns and the status history.
 */

export const INVENTORY_ADJUSTMENTS_CREATE_RPC = 'inventory.adjustments.create';
export const INVENTORY_ADJUSTMENTS_UPDATE_RPC = 'inventory.adjustments.update';
export const INVENTORY_ADJUSTMENTS_CONFIRM_RPC = 'inventory.adjustments.confirm';
export const INVENTORY_ADJUSTMENTS_CANCEL_RPC = 'inventory.adjustments.cancel';
export const INVENTORY_ADJUSTMENTS_GET_RPC = 'inventory.adjustments.get';
export const INVENTORY_ADJUSTMENTS_LIST_RPC = 'inventory.adjustments.list';

/** `stock_adjustments.type` (docs/design/05-inventory.md). */
export const adjustmentTypeSchema = z.enum(['OPENING', 'STOCKTAKE', 'MANUAL']);
export type ContractAdjustmentType = z.infer<typeof adjustmentTypeSchema>;

/** `stock_adjustments.status` (the shared DocStatus of 02-conventions.md). */
export const adjustmentStatusSchema = z.enum(['DRAFT', 'CONFIRMED', 'CANCELLED']);
export type ContractAdjustmentStatus = z.infer<typeof adjustmentStatusSchema>;

/**
 * A business date (02-conventions.md): `YYYY-MM-DD`, and the day has to
 * exist — `z.iso.date()` refuses `2026-02-31` instead of letting the service
 * roll it forward to 3 March.
 */
export const businessDateSchema = z.iso.date();

/** Signed dec(18,3) on the wire: a line difference. Zero is a valid outcome
 * (the count matched the system) and simply generates no movement. */
const signedQuantity3Schema = z
  .string()
  .regex(/^[+-]?\d{1,15}(\.\d{1,3})?$/, 'must be a signed decimal with at most 3 fraction digits');

/** Non-negative dec(18,6) on the wire: a unit cost. */
const cost6Schema = z
  .string()
  .regex(/^\d{1,10}(\.\d{1,6})?$/, 'must be a non-negative decimal with at most 6 fraction digits');

export const adjustmentLineInputSchema = z
  .object({
    itemId: z.uuid(),
    /** Position of the line inside the document, from 1; defaults to the
     * line's position in the array. */
    lineNo: z.number().int().min(1).max(9_999).optional(),
    /** The physical count (OPENING and STOCKTAKE). The delta is computed at
     * confirm against the system balance of that moment. */
    countedQty: quantity3Schema.optional(),
    /** Entered directly for a MANUAL correction; computed otherwise. */
    deltaQty: signedQuantity3Schema.optional(),
    /** Required for a positive delta in OPENING and MANUAL
     * (docs/design/05-inventory.md). A positive STOCKTAKE delta without one
     * is priced at the item's current average. */
    unitCostBase: cost6Schema.optional(),
    note: z.string().trim().min(1).max(2_000).optional(),
  })
  .strict();

export type AdjustmentLineInput = z.infer<typeof adjustmentLineInputSchema>;

/**
 * The per-type line rules of docs/design/05-inventory.md: an OPENING or
 * STOCKTAKE line carries a count (the delta is computed at confirm against
 * the system balance), while a MANUAL line enters deltaQty directly and needs
 * a unit cost when it is positive. Returns one human message per violation
 * (empty = valid).
 *
 * `adjustmentCreateMessageSchema` refines with it; the service reuses it when
 * an update replaces the lines of a draft — the update message carries no
 * `type` of its own, the document's is immutable.
 */
export function adjustmentLineIssues(
  type: ContractAdjustmentType,
  lines: ReadonlyArray<AdjustmentLineInput>,
): string[] {
  const issues: string[] = [];
  for (const [index, line] of lines.entries()) {
    const at = `lines[${index}]`;
    if (type === 'MANUAL') {
      if (line.countedQty !== undefined) {
        issues.push(`${at}: a MANUAL line enters deltaQty directly, not a count`);
      }
      if (line.deltaQty === undefined) {
        issues.push(`${at}: a MANUAL line needs deltaQty`);
      } else if (Number(line.deltaQty) > 0 && line.unitCostBase === undefined) {
        issues.push(`${at}: a positive MANUAL delta needs unitCostBase`);
      }
    } else {
      if (line.deltaQty !== undefined) {
        issues.push(`${at}: the delta is computed at confirm; pass countedQty instead`);
      }
      if (line.countedQty === undefined) {
        issues.push(`${at}: a ${type} line needs countedQty`);
      }
      if (type === 'OPENING' && line.unitCostBase === undefined) {
        issues.push(`${at}: an OPENING line needs unitCostBase`);
      }
    }
  }
  return issues;
}

export const adjustmentCreateMessageSchema = z
  .object({
    actor: actorField,
    type: adjustmentTypeSchema,
    businessDate: businessDateSchema,
    reason: z.string().trim().min(1).max(2_000).optional(),
    lines: z.array(adjustmentLineInputSchema).min(1).max(500),
  })
  .strict()
  .superRefine((message, ctx) => {
    for (const issue of adjustmentLineIssues(message.type, message.lines)) {
      // The issue strings carry their own `lines[i]` position.
      ctx.addIssue({ code: 'custom', message: issue });
    }
  });

export type AdjustmentCreateMessage = z.infer<typeof adjustmentCreateMessageSchema>;

export const adjustmentLineSnapshotSchema = z
  .object({
    lineId: z.uuid(),
    itemId: z.uuid(),
    lineNo: z.number().int().min(1),
    /** The system balance captured at confirm; 0 while the document is a
     * draft (the column is not nullable — docs/design/05-inventory.md). */
    systemQty: z.string(),
    countedQty: z.string().nullable(),
    deltaQty: z.string(),
    unitCostBase: z.string().nullable(),
    note: z.string().nullable(),
  })
  .strict();

export type AdjustmentLineSnapshot = z.infer<typeof adjustmentLineSnapshotSchema>;

export const adjustmentSnapshotSchema = z
  .object({
    adjustmentId: z.uuid(),
    docNo: z.string().min(1).max(30),
    type: adjustmentTypeSchema,
    status: adjustmentStatusSchema,
    reason: z.string().nullable(),
    businessDate: businessDateSchema,
    version: z.number().int().min(1),
    confirmedAt: z.string().nullable(),
    confirmedBy: z.uuid().nullable(),
    cancelledAt: z.string().nullable(),
    cancelledBy: z.uuid().nullable(),
    cancelReason: z.string().nullable(),
    lines: z.array(adjustmentLineSnapshotSchema),
  })
  .strict();

export type AdjustmentSnapshot = z.infer<typeof adjustmentSnapshotSchema>;

/** One item that cannot cover a requested outbound — the engine's refusal,
 * carried to the caller unchanged (`inventory.movements-rejected` shape). */
export const stockShortageSchema = z
  .object({
    itemId: z.uuid(),
    requested: z.string(),
    available: z.string(),
  })
  .strict();

export type StockShortage = z.infer<typeof stockShortageSchema>;

export const adjustmentCreateResponseSchema = z.union([
  z.object({ ok: z.literal(true), adjustment: adjustmentSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['unknown_item', 'duplicate_item']),
    })
    .strict(),
]);

export type AdjustmentCreateResponse = z.infer<typeof adjustmentCreateResponseSchema>;

export const adjustmentUpdateMessageSchema = z
  .object({
    actor: actorField,
    adjustmentId: z.uuid(),
    /** Optimistic lock: refuse when the document moved since it was read. */
    expectedVersion: z.number().int().min(1).optional(),
    businessDate: businessDateSchema.optional(),
    reason: z.string().trim().min(1).max(2_000).optional(),
    /** Replaces the draft's lines wholesale when present — a draft is the
     * only editable state of a document. */
    lines: z.array(adjustmentLineInputSchema).min(1).max(500).optional(),
  })
  .strict();

export type AdjustmentUpdateMessage = z.infer<typeof adjustmentUpdateMessageSchema>;

export const adjustmentUpdateResponseSchema = z.union([
  z.object({ ok: z.literal(true), adjustment: adjustmentSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'not_found',
        'not_draft',
        'version_conflict',
        'invalid_line',
        'unknown_item',
        'duplicate_item',
      ]),
    })
    .strict(),
]);

export type AdjustmentUpdateResponse = z.infer<typeof adjustmentUpdateResponseSchema>;

export const adjustmentConfirmMessageSchema = z
  .object({
    actor: actorField,
    adjustmentId: z.uuid(),
    expectedVersion: z.number().int().min(1).optional(),
  })
  .strict();

export type AdjustmentConfirmMessage = z.infer<typeof adjustmentConfirmMessageSchema>;

export const adjustmentConfirmResponseSchema = z.union([
  z.object({ ok: z.literal(true), adjustment: adjustmentSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'not_draft', 'version_conflict', 'invalid_movement']),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.literal('insufficient_stock'),
      shortages: z.array(stockShortageSchema).min(1),
    })
    .strict(),
]);

export type AdjustmentConfirmResponse = z.infer<typeof adjustmentConfirmResponseSchema>;

export const adjustmentCancelMessageSchema = z
  .object({
    actor: actorField,
    adjustmentId: z.uuid(),
    reason: z.string().trim().min(1).max(2_000).optional(),
  })
  .strict();

export type AdjustmentCancelMessage = z.infer<typeof adjustmentCancelMessageSchema>;

export const adjustmentCancelResponseSchema = z.union([
  z.object({ ok: z.literal(true), adjustment: adjustmentSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'invalid_movement']),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.literal('insufficient_stock'),
      shortages: z.array(stockShortageSchema).min(1),
    })
    .strict(),
]);

export type AdjustmentCancelResponse = z.infer<typeof adjustmentCancelResponseSchema>;

export const adjustmentGetMessageSchema = z.object({ adjustmentId: z.uuid() }).strict();

export type AdjustmentGetMessage = z.infer<typeof adjustmentGetMessageSchema>;

export const adjustmentGetResponseSchema = z.union([
  z.object({ ok: z.literal(true), adjustment: adjustmentSnapshotSchema }).strict(),
  z.object({ ok: z.literal(false), reason: z.literal('not_found') }).strict(),
]);

export type AdjustmentGetResponse = z.infer<typeof adjustmentGetResponseSchema>;

export const adjustmentListMessageSchema = z
  .object({
    type: adjustmentTypeSchema.optional(),
    status: adjustmentStatusSchema.optional(),
    limit: z.number().int().min(1).max(100).default(20),
    offset: z.number().int().min(0).default(0),
  })
  .strict();

export type AdjustmentListMessage = z.infer<typeof adjustmentListMessageSchema>;

export const adjustmentListResponseSchema = z
  .object({
    ok: z.literal(true),
    adjustments: z.array(adjustmentSnapshotSchema),
    total: z.number().int().min(0),
    limit: z.number().int().min(1).max(100),
    offset: z.number().int().min(0),
  })
  .strict();

export type AdjustmentListResponse = z.infer<typeof adjustmentListResponseSchema>;

/* ─── parsers ───────────────────────────────────────────────────────────── */

export function parseItemCreateMessage(value: unknown): ItemCreateMessage {
  return itemCreateMessageSchema.parse(value);
}

export function parseItemUpdateMessage(value: unknown): ItemUpdateMessage {
  return itemUpdateMessageSchema.parse(value);
}

export function parseItemArchiveMessage(value: unknown): ItemArchiveMessage {
  return itemArchiveMessageSchema.parse(value);
}

export function parseItemsListMessage(value: unknown): ItemsListMessage {
  return itemsListMessageSchema.parse(value);
}

export function parseItemResolveMessage(value: unknown): ItemResolveMessage {
  return itemResolveMessageSchema.parse(value);
}

export function parseCategoryCreateMessage(value: unknown): CategoryCreateMessage {
  return categoryCreateMessageSchema.parse(value);
}

export function parseCategoryUpdateMessage(value: unknown): CategoryUpdateMessage {
  return categoryUpdateMessageSchema.parse(value);
}

export function parseCategoryDeleteMessage(value: unknown): CategoryDeleteMessage {
  return categoryDeleteMessageSchema.parse(value);
}

export function parseCategoriesListMessage(value: unknown): CategoriesListMessage {
  return categoriesListMessageSchema.parse(value);
}

export function parseAdjustmentCreateMessage(value: unknown): AdjustmentCreateMessage {
  return adjustmentCreateMessageSchema.parse(value);
}

export function parseAdjustmentUpdateMessage(value: unknown): AdjustmentUpdateMessage {
  return adjustmentUpdateMessageSchema.parse(value);
}

export function parseAdjustmentConfirmMessage(value: unknown): AdjustmentConfirmMessage {
  return adjustmentConfirmMessageSchema.parse(value);
}

export function parseAdjustmentCancelMessage(value: unknown): AdjustmentCancelMessage {
  return adjustmentCancelMessageSchema.parse(value);
}

export function parseAdjustmentGetMessage(value: unknown): AdjustmentGetMessage {
  return adjustmentGetMessageSchema.parse(value);
}

export function parseAdjustmentListMessage(value: unknown): AdjustmentListMessage {
  return adjustmentListMessageSchema.parse(value);
}

/* ─── stock reads and alerts (M2.5) ─────────────────────────────────────────
 *
 * The read side of docs/design/05-inventory.md: balances with
 * `available = onHand - reserved`, the item ledger with date/type/source
 * filters, and the advisory `inventory.availability.check` of 12-events.md
 * ("the final decision belongs to inventory").
 *
 * COST VISIBILITY: `costs:read` unlocks cost and margin fields in every service
 * (docs/design/04-auth.md). The gateway verifies the JWT and forwards the
 * caller's permission claims in `permissions`; the service only shapes the
 * response, so `avgCostBase`, `valueBase`, `unitCostBase` and `avgCostAfter`
 * are ABSENT (not null) without that permission — a caller cannot distinguish
 * "no cost" from "zero cost".
 *
 * Decimals travel as strings and business dates as `YYYY-MM-DD`
 * (02-conventions.md).
 */

export const INVENTORY_STOCK_BALANCES_LIST_RPC = 'inventory.stock.balances.list';
export const INVENTORY_STOCK_LEDGER_LIST_RPC = 'inventory.stock.ledger.list';
export const INVENTORY_AVAILABILITY_CHECK_RPC = 'inventory.availability.check';

/** `stock_movements.type` (docs/design/05-inventory.md). */
export const movementTypeSchema = z.enum([
  'OPENING',
  'PURCHASE',
  'PRODUCTION_CONSUME',
  'PRODUCTION_OUTPUT',
  'FUEL_CONSUMPTION',
  'SALE',
  'SALE_RETURN',
  'ADJUSTMENT',
]);
export type ContractMovementType = z.infer<typeof movementTypeSchema>;

/** `stock_movements.sourceType`. */
export const stockSourceTypeSchema = z.enum([
  'PURCHASE_INVOICE',
  'PRODUCTION_RUN',
  'FUEL_USAGE',
  'SALES_INVOICE',
  'SALES_RETURN',
  'STOCK_ADJUSTMENT',
]);
export type ContractStockSourceType = z.infer<typeof stockSourceTypeSchema>;

/** The permission that unlocks cost fields (docs/design/04-auth.md). */
export const COSTS_READ_PERMISSION = 'costs:read';

/** JWT permission claims the gateway forwards with a read request. */
const permissionsField = z.array(z.string().min(1).max(120)).max(64).default([]);

/** One balance row: on hand, reserved, and the derived `available`. */
export const stockBalanceRowSchema = z
  .object({
    itemId: z.uuid(),
    sku: z.string().min(1).max(40),
    name: z.string().min(1).max(160),
    nameEn: z.string().max(160).nullable(),
    type: itemTypeSchema,
    unitCode: z.string().min(1).max(10),
    unitName: z.string().min(1).max(40),
    /** Present when the item has an image; absent on older payloads. */
    imageKey: z.string().min(1).max(200).nullable().optional(),
    imageUrl: z.url().nullable().optional(),
    onHand: z.string(),
    reserved: z.string(),
    /** onHand - reserved, computed per 05-inventory.md. */
    available: z.string(),
    minStockLevel: z.string().nullable(),
    /** minStockLevel is set and available stock is below it. */
    lowStock: z.boolean(),
    lastMovementAt: z.string().nullable(),
    /** Present only with `costs:read`. */
    avgCostBase: z.string().optional(),
    /** Present only with `costs:read`. */
    valueBase: z.string().optional(),
  })
  .strict();

export type StockBalanceRow = z.infer<typeof stockBalanceRowSchema>;

export const balancesListMessageSchema = z
  .object({
    search: z.string().trim().min(1).max(120).optional(),
    type: itemTypeSchema.optional(),
    categoryId: z.uuid().optional(),
    /** Only the items whose balance sits below their threshold. */
    lowStockOnly: z.boolean().default(false),
    permissions: permissionsField,
    limit: z.number().int().min(1).max(100).default(50),
    offset: z.number().int().min(0).default(0),
  })
  .strict();

export type BalancesListMessage = z.infer<typeof balancesListMessageSchema>;

export const balancesListResponseSchema = z
  .object({
    ok: z.literal(true),
    balances: z.array(stockBalanceRowSchema),
    total: z.number().int().min(0),
    limit: z.number().int().min(1).max(100),
    offset: z.number().int().min(0),
    /** Whether this response carried the cost fields. */
    costsVisible: z.boolean(),
  })
  .strict();

export type BalancesListResponse = z.infer<typeof balancesListResponseSchema>;

/** One ledger row — the append-only history of a balance. */
export const stockLedgerRowSchema = z
  .object({
    movementId: z.uuid(),
    itemId: z.uuid(),
    sku: z.string().min(1).max(40),
    name: z.string().min(1).max(160),
    type: movementTypeSchema,
    quantity: z.string(),
    balanceAfter: z.string(),
    sourceType: stockSourceTypeSchema,
    sourceId: z.uuid(),
    sourceLineId: z.uuid().nullable(),
    reversalOfId: z.uuid().nullable(),
    businessDate: businessDateSchema,
    occurredAt: z.string(),
    note: z.string().nullable(),
    /** Present only with `costs:read`. */
    unitCostBase: z.string().optional(),
    /** Present only with `costs:read`. */
    valueBase: z.string().optional(),
    /** Present only with `costs:read`. */
    avgCostAfter: z.string().optional(),
  })
  .strict();

export type StockLedgerRow = z.infer<typeof stockLedgerRowSchema>;

/** Explicit orderings of the stock history: the default is newest first. */
export const ledgerSortSchema = z.enum(['occurredAt_desc', 'occurredAt_asc']);
export type LedgerSort = z.infer<typeof ledgerSortSchema>;

/**
 * Keyset cursor for the stock ledger: `sort|occurredAt|id`, base64url. The
 * sort tag makes a cursor from one ordering invalid for another.
 */
export function encodeLedgerCursor(
  row: Pick<StockLedgerRow, 'occurredAt' | 'movementId'>,
  sort: LedgerSort,
): string {
  return encodeCursor([sort, row.occurredAt, row.movementId]);
}

/** The cursor's parts, or `null` when it is not one this contract issued. */
export function decodeLedgerCursor(
  cursor: string,
): { sort: LedgerSort; occurredAt: string; id: string } | null {
  const parts = decodeCursor(cursor);
  if (parts === null || parts.length !== 3) return null;
  const [sortText, occurredAt, id] = parts;
  if (sortText === undefined || occurredAt === undefined || id === undefined) {
    return null;
  }
  const sort = ledgerSortSchema.safeParse(sortText);
  if (!sort.success) return null;
  const occurred = new Date(occurredAt);
  if (Number.isNaN(occurred.getTime()) || occurred.toISOString() !== occurredAt) {
    return null;
  }
  if (!z.uuid().safeParse(id).success) return null;
  return { sort: sort.data, occurredAt, id };
}

export const ledgerListMessageSchema = z
  .object({
    itemId: z.uuid().optional(),
    type: movementTypeSchema.optional(),
    sourceType: stockSourceTypeSchema.optional(),
    sourceId: z.uuid().optional(),
    /** Inclusive `businessDate` bounds. */
    from: businessDateSchema.optional(),
    to: businessDateSchema.optional(),
    permissions: permissionsField,
    /** Explicit ordering; omitted = newest `occurredAt` first. */
    sort: ledgerSortSchema.optional(),
    limit: z.number().int().min(1).max(100).default(50),
    offset: z.number().int().min(0).default(0),
    /** Opaque keyset cursor from `nextCursor`; omitted = the first page. */
    cursor: z.string().min(1).optional(),
  })
  .strict()
  .refine(
    (message) =>
      message.cursor === undefined ||
      decodeLedgerCursor(message.cursor)?.sort === (message.sort ?? 'occurredAt_desc'),
    { message: '`cursor` is not a value this route issued for this sort', path: ['cursor'] },
  )
  .refine((message) => message.cursor === undefined || message.offset === 0, {
    message: '`cursor` cannot be combined with `offset`',
    path: ['offset'],
  });

export type LedgerListMessage = z.infer<typeof ledgerListMessageSchema>;

export const ledgerListResponseSchema = z
  .object({
    ok: z.literal(true),
    movements: z.array(stockLedgerRowSchema),
    total: z.number().int().min(0),
    limit: z.number().int().min(1).max(100),
    offset: z.number().int().min(0),
    /** Cursor for the next page, or null when this page is the last one. */
    nextCursor: z.string().nullable().optional(),
    costsVisible: z.boolean(),
  })
  .strict();

export type LedgerListResponse = z.infer<typeof ledgerListResponseSchema>;

/* ─── availability.check ────────────────────────────────────────────────── */

export const availabilityCheckMessageSchema = z
  .object({
    lines: z
      .array(
        z
          .object({
            itemId: z.uuid(),
            /** The quantity the caller intends to take. */
            quantity: quantity3Schema,
          })
          .strict(),
      )
      .min(1)
      .max(200),
  })
  .strict();

export type AvailabilityCheckMessage = z.infer<typeof availabilityCheckMessageSchema>;

export const availabilityLineSchema = z
  .object({
    itemId: z.uuid(),
    sku: z.string().min(1).max(40),
    onHand: z.string(),
    reserved: z.string(),
    available: z.string(),
    requested: z.string(),
    /** available >= requested. Advisory: inventory decides at confirmation. */
    sufficient: z.boolean(),
  })
  .strict();

export type AvailabilityLine = z.infer<typeof availabilityLineSchema>;

export const availabilityCheckResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      lines: z.array(availabilityLineSchema).min(1),
      allSufficient: z.boolean(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.literal('unknown_item'),
      itemIds: z.array(z.uuid()).min(1),
    })
    .strict(),
]);

export type AvailabilityCheckResponse = z.infer<typeof availabilityCheckResponseSchema>;

export function parseBalancesListMessage(value: unknown): BalancesListMessage {
  return balancesListMessageSchema.parse(value);
}

export function parseLedgerListMessage(value: unknown): LedgerListMessage {
  return ledgerListMessageSchema.parse(value);
}

export function parseAvailabilityCheckMessage(value: unknown): AvailabilityCheckMessage {
  return availabilityCheckMessageSchema.parse(value);
}
