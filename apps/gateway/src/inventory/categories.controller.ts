import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { z } from 'zod';
import {
  INVENTORY_CATEGORIES_CREATE_RPC,
  INVENTORY_CATEGORIES_DELETE_RPC,
  INVENTORY_CATEGORIES_IMAGES_UPLOAD_RPC,
  INVENTORY_CATEGORIES_LIST_RPC,
  INVENTORY_CATEGORIES_UPDATE_RPC,
  categoriesListMessageSchema,
  categoriesListResponseSchema,
  categoryCreateMessageSchema,
  categoryCreateResponseSchema,
  categoryDeleteMessageSchema,
  categoryDeleteResponseSchema,
  categorySnapshotSchema,
  categoryUpdateMessageSchema,
  categoryUpdateResponseSchema,
  itemImageSchema,
  itemImageUploadMessageSchema,
  itemImageUploadResponseSchema,
  type AccessTokenClaims,
  type CategoriesListMessage,
  type CategoriesListResponse,
  type CategoryCreateMessage,
  type CategoryCreateResponse,
  type CategoryDeleteMessage,
  type CategoryDeleteResponse,
  type CategorySnapshot,
  type CategoryUpdateMessage,
  type CategoryUpdateResponse,
  type ItemImage,
  type ItemImageUploadMessage,
  type ItemImageUploadResponse,
} from '@bkdash/contracts';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { ImageUploadRoute } from '../throttle/throttler.setup.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { actorOf } from '../identity/identity.request-context.js';
import { throwRefusal } from '../http/refusals.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';
import { zodBodySchema } from '../http/api-schema.js';

/**
 * The item categories (05-inventory.md): `/v1/categories`. Items name a
 * category, so the go-live import (M7.5) needs to read the existing names and
 * add the missing ones before it creates its items.
 *
 * A category carries the tank sizes the finished-good form offers and an
 * optional picture (uploaded through `POST /v1/categories/images`). It is
 * edited in place and deleted only while no item references it, so an
 * unreferenced grouping can be retired without detaching history; deletion
 * answers `409 category_in_use` otherwise.
 */

export const categoriesListQuerySchema = z
  .object({
    includeInactive: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

const createBodySchema = categoryCreateMessageSchema.omit({ actor: true });
const updateBodySchema = categoryUpdateMessageSchema.omit({
  actor: true,
  categoryId: true,
});
/** The upload body is the RPC message minus the actor the gateway injects. */
const uploadCategoryImageBodySchema = itemImageUploadMessageSchema.omit({
  actor: true,
});
type UploadCategoryImageBody = z.infer<typeof uploadCategoryImageBodySchema>;

const categoryIdParamSchema = z.uuid();
const categoryResponseSchema = z.object({ category: categorySnapshotSchema }).strict();

const CREATE_CATEGORY_EXAMPLE = {
  name: '\u062e\u0632\u0627\u0646\u0627\u062a',
  nameEn: 'Tanks',
  sortOrder: 10,
  sizes: [500, 1000],
};

@ApiTags('categories')
@ApiBearerAuth('authAccessToken')
@Controller('categories')
export class CategoriesController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Get()
  @RequirePermissions('inventory:read')
  @ApiOperation({ summary: 'List the item categories' })
  async list(
    @Query(new ZodValidationPipe(categoriesListQuerySchema))
    query: z.infer<typeof categoriesListQuerySchema>,
  ): Promise<Omit<CategoriesListResponse, 'ok'>> {
    const payload: CategoriesListMessage = {
      ...query,
      includeInactive: query.includeInactive ?? false,
    };
    return this.rpc.callWithoutOk<CategoriesListResponse>({
      queue: INVENTORY_CATEGORIES_LIST_RPC,
      request: categoriesListMessageSchema,
      payload,
      response: categoriesListResponseSchema,
    });
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('inventory:adjust')
  @ApiOperation({ summary: 'Create a category' })
  @ApiBody({
    schema: zodBodySchema(createBodySchema),
    examples: { tanks: { summary: 'A category', value: CREATE_CATEGORY_EXAMPLE } },
  })
  @ApiResponse({ status: 201, description: 'The created category' })
  async create(
    @Body(new ZodValidationPipe(createBodySchema))
    body: z.infer<typeof createBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ category: CategorySnapshot }> {
    const payload: CategoryCreateMessage = { ...body, actor: actorOf(claims) };
    const response = await this.rpc.call<CategoryCreateResponse>({
      queue: INVENTORY_CATEGORIES_CREATE_RPC,
      request: categoryCreateMessageSchema,
      payload,
      response: categoryCreateResponseSchema,
    });
    return { category: response.category };
  }

  @Post('images')
  @HttpCode(HttpStatus.CREATED)
  @ImageUploadRoute()
  @RequirePermissions('inventory:adjust')
  @ApiOperation({
    summary: 'Upload a category image',
    description:
      'JPEG, PNG or WebP up to 5 MiB, as base64 JSON. Returns an `imageKey` ' +
      'and a short-lived signed `imageUrl`; attach the key to a category with ' +
      '`POST /categories` or `PATCH /categories/{categoryId}`. The bucket ' +
      'stays private and the signed URL expires after one hour.',
  })
  @ApiBody({ schema: zodBodySchema(uploadCategoryImageBodySchema) })
  @ApiResponse({
    status: 201,
    description: 'The stored image key and its signed link',
    schema: zodBodySchema(itemImageSchema),
  })
  @ApiResponse({
    status: 422,
    description: 'invalid_body (not a JPEG, PNG or WebP image)',
  })
  @ApiResponse({
    status: 503,
    description: 'service_unavailable (object storage is unavailable)',
  })
  async uploadImage(
    @Body(new ZodValidationPipe(uploadCategoryImageBodySchema))
    body: UploadCategoryImageBody,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<ItemImage> {
    const response = await this.rpc.call<ItemImageUploadResponse>({
      queue: INVENTORY_CATEGORIES_IMAGES_UPLOAD_RPC,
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

  @Patch(':categoryId')
  @RequirePermissions('inventory:adjust')
  @ApiOperation({
    summary: 'Update a category',
    description:
      'Absent = unchanged, null = cleared (nameEn, imageKey). Replacing or ' +
      'clearing imageKey deletes the previous stored image on a best-effort ' +
      'basis. Sizes travel ascending and unique.',
  })
  @ApiParam({ name: 'categoryId', schema: { type: 'string', format: 'uuid' } })
  @ApiResponse({
    status: 200,
    description: 'The updated category',
    schema: zodBodySchema(categoryResponseSchema),
  })
  async update(
    @Param('categoryId', new ZodValidationPipe(categoryIdParamSchema))
    categoryId: string,
    @Body(new ZodValidationPipe(updateBodySchema))
    body: z.infer<typeof updateBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ category: CategorySnapshot }> {
    const payload: CategoryUpdateMessage = {
      ...body,
      categoryId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<CategoryUpdateResponse>({
      queue: INVENTORY_CATEGORIES_UPDATE_RPC,
      request: categoryUpdateMessageSchema,
      payload,
      response: categoryUpdateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { category: response.category };
  }

  @Delete(':categoryId')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('inventory:adjust')
  @ApiOperation({
    summary: 'Delete a category',
    description:
      'Deletes a category no item references and removes its stored image on ' +
      'a best-effort basis. Refused with `409 category_in_use` while any ' +
      'item points at it (archive the items first).',
  })
  @ApiParam({ name: 'categoryId', schema: { type: 'string', format: 'uuid' } })
  @ApiResponse({
    status: 200,
    description: 'The deleted category id',
  })
  @ApiResponse({
    status: 409,
    description: 'category_in_use (items still reference the category)',
  })
  async remove(
    @Param('categoryId', new ZodValidationPipe(categoryIdParamSchema))
    categoryId: string,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ categoryId: string }> {
    const payload: CategoryDeleteMessage = {
      categoryId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<CategoryDeleteResponse>({
      queue: INVENTORY_CATEGORIES_DELETE_RPC,
      request: categoryDeleteMessageSchema,
      payload,
      response: categoryDeleteResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { categoryId: response.categoryId };
  }
}
