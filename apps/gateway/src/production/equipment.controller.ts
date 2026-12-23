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
  PRODUCTION_EQUIPMENT_CREATE_RPC,
  PRODUCTION_EQUIPMENT_GET_RPC,
  PRODUCTION_EQUIPMENT_LIST_RPC,
  PRODUCTION_EQUIPMENT_UPDATE_RPC,
  equipmentCreateMessageSchema,
  equipmentCreateResponseSchema,
  equipmentGetMessageSchema,
  equipmentGetResponseSchema,
  equipmentListMessageSchema,
  equipmentListResponseSchema,
  equipmentUpdateMessageSchema,
  equipmentUpdateResponseSchema,
  type AccessTokenClaims,
  type EquipmentCreateResponse,
  type EquipmentListMessage,
  type EquipmentListResponse,
} from '@bkdash/contracts';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { actorOf } from '../identity/identity.request-context.js';
import { throwRefusal } from '../http/refusals.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';
import { equipmentListQuery, idParam } from './production.schemas.js';

/** `actor` is the gateway's, never the body's (the M2.11 convention). */
const equipmentCreateBody = equipmentCreateMessageSchema.omit({ actor: true });
const equipmentUpdateBody = equipmentUpdateMessageSchema.omit({
  actor: true,
  equipmentId: true,
});

/**
 * The equipment routes of the production surface (M3.7, 07-production.md):
 * `/v1/equipment`. The service owns the rules; the gateway owns the token's
 * `production:read` / `production:write` and the actor on the audit columns.
 */
@ApiTags('production')
@ApiBearerAuth('authAccessToken')
@Controller('equipment')
export class EquipmentController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Get()
  @RequirePermissions('production:read')
  @ApiOperation({ summary: 'List equipment' })
  async list(
    @Query(new ZodValidationPipe(equipmentListQuery))
    query: z.infer<typeof equipmentListQuery>,
  ) {
    const message: EquipmentListMessage = {
      ...query,
      includeRetired: query.includeRetired ?? false,
    };
    const response = await this.rpc.call<EquipmentListResponse>({
      queue: PRODUCTION_EQUIPMENT_LIST_RPC,
      request: equipmentListMessageSchema,
      payload: message,
      response: equipmentListResponseSchema,
    });
    return {
      equipment: response.equipment,
      total: response.total,
      limit: response.limit,
      offset: response.offset,
    };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('production:write')
  @ApiOperation({ summary: 'Create equipment' })
  async create(
    @CurrentUser() user: AccessTokenClaims,
    @Body(new ZodValidationPipe(equipmentCreateBody))
    body: z.infer<typeof equipmentCreateBody>,
  ) {
    // The reply is validated against `equipmentCreateResponseSchema`, whose
    // failure branch REQUIRES `reason`, so it is total: no fallback code can
    // reach a client (P0.2).
    const response = await this.rpc.call<EquipmentCreateResponse>({
      queue: PRODUCTION_EQUIPMENT_CREATE_RPC,
      request: equipmentCreateMessageSchema,
      payload: { ...body, actor: actorOf(user) },
      response: equipmentCreateResponseSchema,
    });
    if (!response.ok) throwRefusal(response.reason);
    return { equipment: response.equipment };
  }

  @Get(':equipmentId')
  @RequirePermissions('production:read')
  @ApiOperation({ summary: 'One equipment' })
  async get(@Param('equipmentId', new ZodValidationPipe(idParam)) equipmentId: string) {
    const response = await this.rpc.call<{
      ok: boolean;
      equipment?: unknown;
      reason?: string;
    }>({
      queue: PRODUCTION_EQUIPMENT_GET_RPC,
      request: equipmentGetMessageSchema,
      payload: { equipmentId },
      response: equipmentGetResponseSchema,
    });
    if (!response.ok) throwRefusal(response.reason ?? 'not_found');
    return { equipment: response.equipment };
  }

  @Patch(':equipmentId')
  @RequirePermissions('production:write')
  @ApiOperation({ summary: 'Update equipment (absent = unchanged)' })
  async update(
    @CurrentUser() user: AccessTokenClaims,
    @Param('equipmentId', new ZodValidationPipe(idParam)) equipmentId: string,
    @Body(new ZodValidationPipe(equipmentUpdateBody))
    body: z.infer<typeof equipmentUpdateBody>,
  ) {
    const response = await this.rpc.call<{
      ok: boolean;
      equipment?: unknown;
      reason?: string;
    }>({
      queue: PRODUCTION_EQUIPMENT_UPDATE_RPC,
      request: equipmentUpdateMessageSchema,
      payload: { ...body, equipmentId, actor: actorOf(user) },
      response: equipmentUpdateResponseSchema,
    });
    if (!response.ok) throwRefusal(response.reason ?? 'not_found');
    return { equipment: response.equipment };
  }
}
