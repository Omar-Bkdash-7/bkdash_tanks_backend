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
  INVENTORY_UNITS_CREATE_RPC,
  INVENTORY_UNITS_LIST_RPC,
  INVENTORY_UNITS_UPDATE_RPC,
  unitCodeSchema,
  unitCreateMessageSchema,
  unitCreateResponseSchema,
  unitSnapshotSchema,
  unitUpdateMessageSchema,
  unitUpdateResponseSchema,
  unitsListMessageSchema,
  unitsListResponseSchema,
  type AccessTokenClaims,
  type UnitCreateMessage,
  type UnitCreateResponse,
  type UnitSnapshot,
  type UnitUpdateMessage,
  type UnitUpdateResponse,
  type UnitsListMessage,
  type UnitsListResponse,
} from '@bkdash/contracts';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { actorOf } from '../identity/identity.request-context.js';
import { throwRefusal } from '../http/refusals.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';
import { zodBodySchema } from '../http/api-schema.js';

/**
 * The measurement units (05-inventory.md): `/v1/units`. Every route is
 * readable with `inventory:read` so a go-live import can check its unit
 * column before it writes an item (M7.5). An admin with `inventory:adjust`
 * adds a unit or changes its name, kind and item-type availability; a unit's
 * code is immutable because items reference it.
 */

const createBodySchema = unitCreateMessageSchema.omit({ actor: true });
const updateBodySchema = unitUpdateMessageSchema.omit({ actor: true, code: true });
const unitResponseSchema = z.object({ unit: unitSnapshotSchema }).strict();
const unitCodeParamSchema = unitCodeSchema;

const CREATE_UNIT_EXAMPLE = {
  code: 'BAG',
  name: 'كيس',
  nameEn: 'Bag',
  kind: 'COUNT',
  itemTypes: ['RAW_MATERIAL', 'CONSUMABLE'],
};

@ApiTags('units')
@ApiBearerAuth('authAccessToken')
@Controller('units')
export class UnitsController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Get()
  @RequirePermissions('inventory:read')
  @ApiOperation({ summary: 'List the measurement units' })
  async list(): Promise<{ units: UnitSnapshot[] }> {
    const payload: UnitsListMessage = {};
    const response = await this.rpc.call<UnitsListResponse>({
      queue: INVENTORY_UNITS_LIST_RPC,
      request: unitsListMessageSchema,
      payload,
      response: unitsListResponseSchema,
    });
    return { units: response.units };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('inventory:adjust')
  @ApiOperation({ summary: 'Create a measurement unit' })
  @ApiBody({
    schema: zodBodySchema(createBodySchema),
    examples: { bag: { summary: 'A count unit for raw materials', value: CREATE_UNIT_EXAMPLE } },
  })
  @ApiResponse({
    status: 201,
    description: 'The created unit',
    schema: zodBodySchema(unitResponseSchema),
  })
  @ApiResponse({
    status: 409,
    description: 'duplicate_code (a unit with this code already exists)',
  })
  async create(
    @Body(new ZodValidationPipe(createBodySchema))
    body: z.infer<typeof createBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ unit: UnitSnapshot }> {
    const payload: UnitCreateMessage = { ...body, actor: actorOf(claims) };
    const response = await this.rpc.call<UnitCreateResponse>({
      queue: INVENTORY_UNITS_CREATE_RPC,
      request: unitCreateMessageSchema,
      payload,
      response: unitCreateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { unit: response.unit };
  }

  @Patch(':code')
  @RequirePermissions('inventory:adjust')
  @ApiOperation({
    summary: 'Update a measurement unit',
    description:
      'Absent = unchanged, null = cleared (nameEn), empty itemTypes = every item type. The code is immutable.',
  })
  @ApiParam({
    name: 'code',
    description: 'The unit code; trimmed and upper-cased before lookup.',
    schema: { type: 'string', minLength: 1, maxLength: 10, pattern: '^[A-Za-z0-9._-]+$' },
  })
  @ApiResponse({
    status: 200,
    description: 'The updated unit',
    schema: zodBodySchema(unitResponseSchema),
  })
  @ApiResponse({ status: 404, description: 'not_found (no unit with this code)' })
  async update(
    @Param('code', new ZodValidationPipe(unitCodeParamSchema)) code: string,
    @Body(new ZodValidationPipe(updateBodySchema))
    body: z.infer<typeof updateBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ unit: UnitSnapshot }> {
    const payload: UnitUpdateMessage = {
      ...body,
      code,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<UnitUpdateResponse>({
      queue: INVENTORY_UNITS_UPDATE_RPC,
      request: unitUpdateMessageSchema,
      payload,
      response: unitUpdateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { unit: response.unit };
  }
}
