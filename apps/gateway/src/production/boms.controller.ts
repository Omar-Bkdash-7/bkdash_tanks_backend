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
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import {
  PRODUCTION_BOMS_ACTIVATE_RPC,
  PRODUCTION_BOMS_CREATE_RPC,
  PRODUCTION_BOMS_GET_RPC,
  PRODUCTION_BOMS_LIST_RPC,
  PRODUCTION_BOMS_UPDATE_RPC,
  bomActivateMessageSchema,
  bomActivateResponseSchema,
  bomCreateMessageSchema,
  bomCreateResponseSchema,
  bomGetMessageSchema,
  bomGetResponseSchema,
  bomUpdateMessageSchema,
  bomUpdateResponseSchema,
  bomsListMessageSchema,
  bomsListResponseSchema,
  type AccessTokenClaims,
  type BomCreateResponse,
  type BomsListMessage,
  type BomsListResponse,
} from '@bkdash/contracts';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { actorOf } from '../identity/identity.request-context.js';
import { throwRefusal } from '../http/refusals.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';
import { bomListQuery, idParam } from './production.schemas.js';

const bomCreateBody = bomCreateMessageSchema.omit({ actor: true });
const bomUpdateBody = bomUpdateMessageSchema.omit({ actor: true, bomId: true });

/**
 * The bill-of-materials routes of the production surface (M3.7,
 * 07-production.md): `/v1/boms`. A recipe stays DRAFT until it is activated;
 * activation archives the previous version.
 */
@ApiTags('production')
@ApiBearerAuth('authAccessToken')
@Controller('boms')
export class BomsController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Get()
  @RequirePermissions('production:read')
  @ApiOperation({ summary: 'List recipes' })
  async list(
    @Query(new ZodValidationPipe(bomListQuery))
    query: z.infer<typeof bomListQuery>,
  ) {
    const message: BomsListMessage = { ...query };
    const response = await this.rpc.call<BomsListResponse>({
      queue: PRODUCTION_BOMS_LIST_RPC,
      request: bomsListMessageSchema,
      payload: message,
      response: bomsListResponseSchema,
    });
    return {
      boms: response.boms,
      total: response.total,
      limit: response.limit,
      offset: response.offset,
    };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('production:write')
  @ApiOperation({ summary: 'Create a DRAFT recipe' })
  async create(
    @CurrentUser() user: AccessTokenClaims,
    @Body(new ZodValidationPipe(bomCreateBody))
    body: z.infer<typeof bomCreateBody>,
  ) {
    const response = await this.rpc.call<BomCreateResponse>({
      queue: PRODUCTION_BOMS_CREATE_RPC,
      request: bomCreateMessageSchema,
      payload: { ...body, actor: actorOf(user) },
      response: bomCreateResponseSchema,
    });
    if (!response.ok) throwRefusal(response.reason);
    return { bom: response.bom };
  }

  @Get(':bomId')
  @RequirePermissions('production:read')
  @ApiOperation({ summary: 'One recipe with its lines' })
  async get(@Param('bomId', new ZodValidationPipe(idParam)) bomId: string) {
    const response = await this.rpc.call<{
      ok: boolean;
      bom?: unknown;
      reason?: string;
    }>({
      queue: PRODUCTION_BOMS_GET_RPC,
      request: bomGetMessageSchema,
      payload: { bomId },
      response: bomGetResponseSchema,
    });
    if (!response.ok) throwRefusal(response.reason ?? 'not_found');
    return { bom: response.bom };
  }

  @Patch(':bomId')
  @RequirePermissions('production:write')
  @ApiOperation({ summary: 'Edit a DRAFT recipe' })
  async update(
    @CurrentUser() user: AccessTokenClaims,
    @Param('bomId', new ZodValidationPipe(idParam)) bomId: string,
    @Body(new ZodValidationPipe(bomUpdateBody))
    body: z.infer<typeof bomUpdateBody>,
  ) {
    const response = await this.rpc.call<{
      ok: boolean;
      bom?: unknown;
      reason?: string;
    }>({
      queue: PRODUCTION_BOMS_UPDATE_RPC,
      request: bomUpdateMessageSchema,
      payload: { ...body, bomId, actor: actorOf(user) },
      response: bomUpdateResponseSchema,
    });
    if (!response.ok) throwRefusal(response.reason ?? 'not_found');
    return { bom: response.bom };
  }

  @Post(':bomId/activate')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('production:write')
  @ApiOperation({ summary: 'Activate a recipe (archives the previous version)' })
  async activate(
    @CurrentUser() user: AccessTokenClaims,
    @Param('bomId', new ZodValidationPipe(idParam)) bomId: string,
  ) {
    const response = await this.rpc.call<{
      ok: boolean;
      bom?: unknown;
      reason?: string;
    }>({
      queue: PRODUCTION_BOMS_ACTIVATE_RPC,
      request: bomActivateMessageSchema,
      payload: { bomId, actor: actorOf(user) },
      response: bomActivateResponseSchema,
    });
    if (!response.ok) throwRefusal(response.reason ?? 'not_found');
    return { bom: response.bom };
  }
}
