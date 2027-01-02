import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import {
  INVENTORY_ITEMS_ARCHIVE_RPC,
  INVENTORY_ITEMS_CREATE_RPC,
  INVENTORY_ITEMS_IMAGES_UPLOAD_RPC,
  INVENTORY_ITEMS_LIST_RPC,
  INVENTORY_ITEMS_UPDATE_RPC,
  SALES_PRICE_LISTS_LIST_RPC,
  SALES_PRICE_LISTS_UPSERT_ITEM_RPC,
  itemArchiveMessageSchema,
  itemArchiveResponseSchema,
  itemCreateMessageSchema,
  itemCreateResponseSchema,
  itemImageSchema,
  itemImageUploadMessageSchema,
  itemImageUploadResponseSchema,
  itemSnapshotSchema,
  itemTypeSchema,
  itemUpdateMessageSchema,
  itemUpdateResponseSchema,
  priceListItemUpsertMessageSchema,
  priceListItemUpsertResponseSchema,
  priceListsListMessageSchema,
  priceListsListResponseSchema,
  tankSpecFieldsSchema,
  itemsListMessageSchema,
  itemsListResponseSchema,
  type AccessTokenClaims,
  type ItemCreateMessage,
  type ItemCreateResponse,
  type ItemImage,
  type ItemImageUploadMessage,
  type ItemImageUploadResponse,
  type ItemSnapshot,
  type ItemUpdateMessage,
  type ItemUpdateResponse,
  type ItemsListMessage,
  type ItemsListResponse,
  type PriceListItemUpsertResponse,
  type PriceListsListMessage,
  type PriceListsListResponse,
} from '@bkdash/contracts';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { ImageUploadRoute } from '../throttle/throttler.setup.js';
import { CONFIG, type AppConfig } from '@bkdash/common';
import { DOMAIN_RPC, ITEM_LIST_CACHE } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { actorOf } from '../identity/identity.request-context.js';
import type { ItemListCachePort } from './item-list-cache.js';
import { throwRefusal } from '../http/refusals.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';
import { zodBodySchema } from '../http/api-schema.js';

/**
 * The catalogue routes (M2.11, 05-inventory.md): `/v1/items`.
 *
 * Permissions: `inventory:read` to list, `inventory:adjust` for a write —
 * the permission guard rejects before any broker call, and inventory records
 * the actor from the verified token (never a body field).
 *
 * The list carries a SHORT-TTL cache (five seconds) because every screen
 * reads it and the catalogue changes rarely. The cache lives behind the
 * `ITEM_LIST_CACHE` port: shared Redis in production, so one replica's write
 * invalidates the list for ALL replicas, and in-process memory in the e2e
 * suites without Redis. The cache key is the parsed query, so two different
 * filters can never share an answer.
 */

const itemListPageSchema = itemsListResponseSchema.omit({ ok: true });
type ItemListPage = z.infer<typeof itemListPageSchema>;
const itemResponseSchema = z.object({ item: itemSnapshotSchema }).strict();
/** The upload body is the RPC message minus the actor the gateway injects. */
const uploadItemImageBodySchema = itemImageUploadMessageSchema.omit({ actor: true });
type UploadItemImageBody = z.infer<typeof uploadItemImageBodySchema>;

const itemListQuerySchema = z
  .object({
    search: z.string().trim().min(1).max(120).optional(),
    type: itemTypeSchema.optional(),
    categoryId: z.uuid().optional(),
    groupCode: z.string().trim().min(1).max(40).optional(),
    capacityLiters: z.coerce.number().int().min(1).max(1_000_000).optional(),
    color: z.string().trim().min(1).max(30).optional(),
    includeArchived: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

type ItemListQuery = z.infer<typeof itemListQuerySchema>;

const itemIdParamSchema = z.uuid();

/** The HTTP body: the contract message minus the actor the gateway injects. */
const createItemBodySchema = z
  .object({
    sku: z
      .string()
      .trim()
      .min(1)
      .max(40)
      .regex(/^[A-Za-z0-9._-]+$/),
    barcode: z.string().trim().min(1).max(64).optional(),
    type: itemTypeSchema,
    name: z.string().trim().min(1).max(160),
    nameEn: z.string().trim().min(1).max(160).optional(),
    description: z.string().trim().max(4_000).optional(),
    categoryId: z.uuid().optional(),
    unitCode: z.string().trim().min(1).max(10),
    groupCode: z.string().trim().min(1).max(40).optional(),
    minStockLevel: z
      .string()
      .regex(/^\d{1,15}(\.\d{1,3})?$/)
      .optional(),
    allowNegative: z.boolean().optional(),
    imageKey: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^items\//, 'must be an item image key'),
    /**
     * The sale price in the deployment's base currency, written to the
     * default price list in the same request as the finished-good create.
     * Required for FINISHED_GOOD so no factory product exists without a price.
     */
    price: z
      .string()
      .trim()
      .regex(/^\d{1,12}(\.\d{1,6})?$/, 'must be a price with at most six decimals')
      .refine((value) => Number(value) > 0, 'must be greater than zero')
      .optional(),
    tankSpec: tankSpecFieldsSchema.optional(),
  })
  .strict()
  .refine(
    (body) => body.type !== 'FINISHED_GOOD' || body.tankSpec !== undefined,
    'a FINISHED_GOOD is a tank: tankSpec is required',
  )
  .refine(
    (body) => body.type === 'FINISHED_GOOD' || body.tankSpec === undefined,
    'tankSpec applies to FINISHED_GOOD items only',
  )
  .refine(
    (body) => body.type !== 'FINISHED_GOOD' || body.price !== undefined,
    { path: ['price'], message: 'a sale price is required for a FINISHED_GOOD' },
  )
  .refine(
    (body) => body.type === 'FINISHED_GOOD' || body.price === undefined,
    { path: ['price'], message: 'price applies to FINISHED_GOOD items only' },
  );

type CreateItemBody = z.infer<typeof createItemBodySchema>;

const CREATE_ITEM_EXAMPLE = {
  sku: 'TANK-1000-L',
  type: 'FINISHED_GOOD',
  name: 'Tank 1000 L',
  nameEn: 'Tank 1000 L',
  unitCode: 'PCS',
  groupCode: 'TANKS',
  minStockLevel: '0',
  imageKey: 'items/018f0000-0000-7cc2-9d3e-0000000000b1.png',
  price: '500000',
  tankSpec: { capacityLiters: 1000, shape: 'VERTICAL_CYLINDER', color: 'blue' },
};

@ApiTags('items')
@ApiBearerAuth('authAccessToken')
@Controller('items')
export class ItemsController {
  constructor(
    @Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort,
    @Inject(ITEM_LIST_CACHE) private readonly cache: ItemListCachePort,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  @Get()
  @RequirePermissions('inventory:read')
  @ApiOperation({
    summary: 'List the catalogue (cached for five seconds)',
    description:
      'Filters: search (Arabic/English name or SKU), type, category, group, ' +
      'tank facets and includeArchived. Costs are not part of this row; the ' +
      'stock balances carry them and hide them without costs:read.',
  })
  @ApiResponse({
    status: 200,
    description: 'The page; every item carries imageKey/imageUrl (null when none)',
    schema: {
      // The model comes from the reply schema minus `ok`; the example stays.
      ...zodBodySchema(itemListPageSchema),
      example: {
        items: [
          {
            itemId: '018f0000-0000-7cc2-9d3e-0000000000a1',
            sku: 'TANK-1000-L',
            barcode: null,
            name: 'Tank 1000 L',
            nameEn: 'Tank 1000 L',
            type: 'FINISHED_GOOD',
            unitCode: 'PCS',
            unitName: 'Piece',
            allowNegative: false,
            minStockLevel: '0',
            groupCode: 'TANKS',
            categoryId: null,
            imageKey: null,
            imageUrl: null,
            isActive: true,
            version: 1,
            tankSpec: {
              itemId: '018f0000-0000-7cc2-9d3e-0000000000a1',
              capacityLiters: 1000,
              shape: 'VERTICAL_CYLINDER',
              color: 'blue',
            },
          },
        ],
        total: 1,
        limit: 20,
        offset: 0,
      },
    },
  })
  async list(@Query(new ZodValidationPipe(itemListQuerySchema)) query: ItemListQuery) {
    const key = JSON.stringify(query);
    const cached = await this.cache.get(key);
    if (cached !== null) {
      const parsed = parseItemListPage(cached);
      if (parsed !== undefined) return parsed;
      // A stale shape is a miss, never an error.
    }
    const response = await this.rpc.call<ItemsListResponse>({
      queue: INVENTORY_ITEMS_LIST_RPC,
      request: itemsListMessageSchema,
      payload: {
        ...query,
        includeArchived: query.includeArchived ?? false,
      } satisfies ItemsListMessage,
      response: itemsListResponseSchema,
    });
    const page: ItemListPage = {
      items: response.items,
      total: response.total,
      limit: response.limit,
      offset: response.offset,
    };
    await this.cache.set(key, JSON.stringify(page));
    return page;
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('inventory:adjust')
  @ApiOperation({ summary: 'Create a catalogue item' })
  @ApiBody({
    description:
      'The item; the service derives allowNegative from type. A FINISHED_GOOD ' +
      'must carry price and tankSpec: price is written to the active default ' +
      'price list in the base currency, and the item is archived if that write fails.',
    examples: { tank: { summary: 'A 1000 L tank', value: CREATE_ITEM_EXAMPLE } },
    schema: zodBodySchema(createItemBodySchema),
  })
  @ApiResponse({
    status: 201,
    description: 'The created item',
    schema: zodBodySchema(itemResponseSchema),
  })
  @ApiResponse({ status: 409, description: 'SKU or barcode already used' })
  @ApiResponse({ status: 422, description: 'Unknown unit or category' })
  async create(
    @Body(new ZodValidationPipe(createItemBodySchema))
    body: CreateItemBody,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ item: ItemSnapshot }> {
    const { price, ...item } = body;
    const response = await this.rpc.call<ItemCreateResponse>({
      queue: INVENTORY_ITEMS_CREATE_RPC,
      request: itemCreateMessageSchema,
      payload: { ...item, actor: actorOf(claims) } satisfies ItemCreateMessage,
      response: itemCreateResponseSchema,
    });
    await this.cache.clear();
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    if (body.type === 'FINISHED_GOOD' && price !== undefined) {
      try {
        await this.setDefaultPrice(response.item.itemId, price, claims);
      } catch (error) {
        // Never leave a finished good without a price: undo the create when
        // the price cannot be written, then report the failure.
        await this.archiveQuietly(response.item.itemId, claims);
        await this.cache.clear();
        throw error;
      }
    }
    return { item: response.item };
  }

  /** Writes the opening sale price to the active default price list. */
  private async setDefaultPrice(
    itemId: string,
    price: string,
    claims: AccessTokenClaims | undefined,
  ): Promise<void> {
    const listPayload: PriceListsListMessage = { includeInactive: false, limit: 200, offset: 0 };
    const lists = await this.rpc.call<PriceListsListResponse>({
      queue: SALES_PRICE_LISTS_LIST_RPC,
      request: priceListsListMessageSchema,
      payload: listPayload,
      response: priceListsListResponseSchema,
    });
    const defaultList = lists.priceLists.find((list) => list.isDefault);
    if (defaultList === undefined) {
      throwRefusal('service_unavailable', 'No active default price list is configured');
    }
    const response = await this.rpc.call<PriceListItemUpsertResponse>({
      queue: SALES_PRICE_LISTS_UPSERT_ITEM_RPC,
      request: priceListItemUpsertMessageSchema,
      payload: {
        actor: actorOf(claims),
        priceListId: defaultList.priceListId,
        items: [
          { itemId, currency: this.config.baseCurrency, minQty: '1', unitPrice: price },
        ],
      },
      response: priceListItemUpsertResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
  }

  /** Best-effort compensation for a finished good whose price write failed. */
  private async archiveQuietly(
    itemId: string,
    claims: AccessTokenClaims | undefined,
  ): Promise<void> {
    try {
      await this.rpc.call({
        queue: INVENTORY_ITEMS_ARCHIVE_RPC,
        request: itemArchiveMessageSchema,
        payload: { itemId, actor: actorOf(claims) },
        response: itemArchiveResponseSchema,
      });
    } catch {
      // The original price failure is the error the caller needs to see.
    }
  }

  @Post('images')
  @HttpCode(HttpStatus.CREATED)
  @ImageUploadRoute()
  @RequirePermissions('inventory:adjust')
  @ApiOperation({
    summary: 'Upload an item image',
    description:
      'JPEG, PNG or WebP up to 5 MiB, as base64 JSON. Returns an `imageKey` ' +
      'and a short-lived signed `imageUrl`; attach the key to an item with ' +
      '`POST /items` or `PATCH /items/{itemId}`. The bucket stays private and ' +
      'the signed URL expires after one hour.',
  })
  @ApiBody({ schema: zodBodySchema(uploadItemImageBodySchema) })
  @ApiResponse({
    status: 201,
    description: 'The stored image key and its signed link',
    schema: zodBodySchema(itemImageSchema),
  })
  @ApiResponse({ status: 422, description: 'invalid_body (not a JPEG, PNG or WebP image)' })
  @ApiResponse({ status: 503, description: 'service_unavailable (object storage is unavailable)' })
  async uploadImage(
    @Body(new ZodValidationPipe(uploadItemImageBodySchema))
    body: UploadItemImageBody,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<ItemImage> {
    const response = await this.rpc.call<ItemImageUploadResponse>({
      queue: INVENTORY_ITEMS_IMAGES_UPLOAD_RPC,
      request: itemImageUploadMessageSchema,
      payload: {
        ...body,
        actor: actorOf(claims),
      } satisfies ItemImageUploadMessage,
      response: itemImageUploadResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(
        response.reason,
        response.reason === 'invalid_body'
          ? 'The image must be a JPEG, PNG or WebP file of at most 5 MiB'
          : undefined,
      );
    }
    return response.image;
  }

  @Patch(':itemId')
  @RequirePermissions('inventory:adjust')
  @ApiOperation({
    summary: 'Update an item',
    description:
      'Absent = unchanged, null = cleared (except imageKey, which cannot be ' +
      'cleared). An item without an image must supply imageKey when it is ' +
      'updated. sku and unitCode are immutable once the item has a movement ' +
      '(409). Replacing imageKey deletes the previous stored image on a ' +
      'best-effort basis.',
  })
  @ApiResponse({
    status: 200,
    description: 'The updated item',
    schema: zodBodySchema(itemResponseSchema),
  })
  async update(
    @Param('itemId', new ZodValidationPipe(itemIdParamSchema)) itemId: string,
    @Body(new ZodValidationPipe(itemUpdateMessageSchema.omit({ actor: true, itemId: true })))
    body: Omit<ItemUpdateMessage, 'actor' | 'itemId'>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ item: ItemSnapshot }> {
    const response = await this.rpc.call<ItemUpdateResponse>({
      queue: INVENTORY_ITEMS_UPDATE_RPC,
      request: itemUpdateMessageSchema,
      payload: { ...body, itemId, actor: actorOf(claims) },
      response: itemUpdateResponseSchema,
    });
    await this.cache.clear();
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { item: response.item };
  }

  @Post(':itemId/archive')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('inventory:adjust')
  @ApiOperation({
    summary: 'Archive an item',
    description: 'Idempotent: archiving an archived item is still 200.',
  })
  @ApiResponse({
    status: 200,
    description: 'The archived item',
    schema: zodBodySchema(itemResponseSchema),
  })
  async archive(
    @Param('itemId', new ZodValidationPipe(itemIdParamSchema)) itemId: string,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ item: ItemSnapshot }> {
    const response = await this.rpc.call<
      | {
          ok: true;
          item: ItemSnapshot;
        }
      | { ok: false; reason: 'not_found' }
    >({
      queue: INVENTORY_ITEMS_ARCHIVE_RPC,
      request: itemArchiveMessageSchema,
      payload: { itemId, actor: actorOf(claims) },
      response: itemArchiveResponseSchema,
    });
    await this.cache.clear();
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { item: response.item };
  }
}

/** Parses a cached page; a corrupt or stale value is a miss. */
function parseItemListPage(cached: string): ItemListPage | undefined {
  try {
    const parsed = itemListPageSchema.safeParse(JSON.parse(cached));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Re-exported for the OpenAPI schema tests. */
export { itemSnapshotSchema };
