import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import {
  PRODUCTION_FUEL_CREATE_RPC,
  PRODUCTION_FUEL_GET_RPC,
  PRODUCTION_FUEL_LIST_RPC,
  PRODUCTION_FUEL_VOID_RPC,
  fuelCreateMessageSchema,
  fuelCreateResponseSchema,
  fuelGetMessageSchema,
  fuelGetResponseSchema,
  fuelLogsListMessageSchema,
  fuelLogsListResponseSchema,
  fuelVoidMessageSchema,
  fuelVoidResponseSchema,
  type AccessTokenClaims,
  type FuelCreateResponse,
  type FuelLogsListMessage,
  type FuelLogsListResponse,
} from '@bkdash/contracts';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { actorOf } from '../identity/identity.request-context.js';
import { throwRefusal } from '../http/refusals.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';
import { fuelListQuery, idParam } from './production.schemas.js';

const fuelCreateBody = fuelCreateMessageSchema.omit({ actor: true });
const fuelVoidBody = fuelVoidMessageSchema.omit({ actor: true, usageId: true });

/**
 * The fuel-log routes of the production surface (M3.7, 07-production.md):
 * `/v1/fuel-usage`. Recording a log consumes inventory through production;
 * voiding it reverses the consumption.
 */
@ApiTags('production')
@ApiBearerAuth('authAccessToken')
@Controller('fuel-usage')
export class FuelUsageController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Get()
  @RequirePermissions('production:read')
  @ApiOperation({ summary: 'List fuel logs' })
  async list(
    @Query(new ZodValidationPipe(fuelListQuery))
    query: z.infer<typeof fuelListQuery>,
  ) {
    const response = await this.rpc.call<FuelLogsListResponse>({
      queue: PRODUCTION_FUEL_LIST_RPC,
      request: fuelLogsListMessageSchema,
      payload: query satisfies FuelLogsListMessage,
      response: fuelLogsListResponseSchema,
    });
    return {
      logs: response.logs,
      total: response.total,
      limit: response.limit,
      offset: response.offset,
    };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('production:write')
  @ApiOperation({ summary: 'Log fuel for an equipment' })
  async create(
    @CurrentUser() user: AccessTokenClaims,
    @Body(new ZodValidationPipe(fuelCreateBody))
    body: z.infer<typeof fuelCreateBody>,
  ) {
    const response = await this.rpc.call<FuelCreateResponse>({
      queue: PRODUCTION_FUEL_CREATE_RPC,
      request: fuelCreateMessageSchema,
      payload: { ...body, actor: actorOf(user) },
      response: fuelCreateResponseSchema,
    });
    if (!response.ok) throwRefusal(response.reason);
    return { log: response.log };
  }

  @Get(':usageId')
  @RequirePermissions('production:read')
  @ApiOperation({ summary: 'One fuel log' })
  async get(@Param('usageId', new ZodValidationPipe(idParam)) usageId: string) {
    const response = await this.rpc.call<{
      ok: boolean;
      log?: unknown;
      reason?: string;
    }>({
      queue: PRODUCTION_FUEL_GET_RPC,
      request: fuelGetMessageSchema,
      payload: { usageId },
      response: fuelGetResponseSchema,
    });
    if (!response.ok) throwRefusal(response.reason ?? 'not_found');
    return { log: response.log };
  }

  @Post(':usageId/void')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('production:write')
  @ApiOperation({ summary: 'Void a fuel log (inventory reverses the consumption)' })
  async void(
    @CurrentUser() user: AccessTokenClaims,
    @Param('usageId', new ZodValidationPipe(idParam)) usageId: string,
    @Body(new ZodValidationPipe(fuelVoidBody))
    body: z.infer<typeof fuelVoidBody>,
  ) {
    const response = await this.rpc.call<{
      ok: boolean;
      log?: unknown;
      reason?: string;
    }>({
      queue: PRODUCTION_FUEL_VOID_RPC,
      request: fuelVoidMessageSchema,
      payload: { ...body, usageId, actor: actorOf(user) },
      response: fuelVoidResponseSchema,
    });
    if (!response.ok) throwRefusal(response.reason ?? 'not_found');
    return { log: response.log };
  }
}
