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
  INVENTORY_ADJUSTMENTS_CANCEL_RPC,
  INVENTORY_ADJUSTMENTS_CONFIRM_RPC,
  INVENTORY_ADJUSTMENTS_CREATE_RPC,
  INVENTORY_ADJUSTMENTS_GET_RPC,
  INVENTORY_ADJUSTMENTS_LIST_RPC,
  INVENTORY_ADJUSTMENTS_UPDATE_RPC,
  adjustmentCancelMessageSchema,
  adjustmentCancelResponseSchema,
  adjustmentConfirmMessageSchema,
  adjustmentConfirmResponseSchema,
  adjustmentCreateMessageSchema,
  adjustmentCreateResponseSchema,
  adjustmentGetMessageSchema,
  adjustmentGetResponseSchema,
  adjustmentListMessageSchema,
  adjustmentListResponseSchema,
  adjustmentLineInputSchema,
  adjustmentSnapshotSchema,
  adjustmentStatusSchema,
  adjustmentTypeSchema,
  adjustmentUpdateMessageSchema,
  adjustmentUpdateResponseSchema,
  businessDateSchema,
  type AccessTokenClaims,
  type AdjustmentCancelMessage,
  type AdjustmentCancelResponse,
  type AdjustmentConfirmMessage,
  type AdjustmentConfirmResponse,
  type AdjustmentCreateMessage,
  type AdjustmentCreateResponse,
  type AdjustmentGetMessage,
  type AdjustmentGetResponse,
  type AdjustmentListMessage,
  type AdjustmentListResponse,
  type AdjustmentSnapshot,
  type AdjustmentUpdateMessage,
  type AdjustmentUpdateResponse,
} from '@bkdash/contracts';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { actorOf } from '../identity/identity.request-context.js';
import { throwRefusal } from '../http/refusals.js';
import { ZodValidationPipe as Pipe } from '../http/zod-validation.pipe.js';
import { zodBodySchema } from '../http/api-schema.js';

/**
 * The stock-adjustment documents (M2.11, 05-inventory.md, flow 5 of
 * 13-flows.md): `/v1/stock-adjustments` — OPENING, STOCKTAKE and MANUAL
 * corrections that stay DRAFT until their confirmation generates the
 * movements.
 */

const adjustmentId = z.uuid();

const createBodySchema = z
  .object({
    type: adjustmentTypeSchema,
    businessDate: businessDateSchema,
    reason: z.string().trim().min(1).max(2_000).optional(),
    lines: z.array(adjustmentLineInputSchema).min(1).max(500),
  })
  .strict();

const updateBodySchema = z
  .object({
    expectedVersion: z.number().int().min(1).optional(),
    businessDate: businessDateSchema.optional(),
    reason: z.string().trim().min(1).max(2_000).optional(),
    lines: z.array(adjustmentLineInputSchema).min(1).max(500).optional(),
  })
  .strict();

const listQuerySchema = z
  .object({
    type: adjustmentTypeSchema.optional(),
    status: adjustmentStatusSchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

const confirmBodySchema = adjustmentConfirmMessageSchema.omit({
  actor: true,
  adjustmentId: true,
});
const cancelBodySchema = adjustmentCancelMessageSchema.omit({
  actor: true,
  adjustmentId: true,
});

const OPENING_EXAMPLE = {
  type: 'OPENING',
  businessDate: '2026-01-01',
  reason: 'go-live count',
  lines: [
    { itemId: '018f0000-0000-7cc2-9d3e-0000000000a1', countedQty: '25', unitCostBase: '150000' },
  ],
};

@ApiTags('stock-adjustments')
@ApiBearerAuth('authAccessToken')
@RequirePermissions('inventory:adjust')
@Controller('stock-adjustments')
export class StockAdjustmentsController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Get()
  @ApiOperation({ summary: 'List adjustment documents' })
  async list(
    @Query(new Pipe(listQuerySchema)) query: z.infer<typeof listQuerySchema>,
  ): Promise<Omit<AdjustmentListResponse, 'ok'>> {
    const payload: AdjustmentListMessage = query;
    return this.rpc.callWithoutOk<AdjustmentListResponse>({
      queue: INVENTORY_ADJUSTMENTS_LIST_RPC,
      request: adjustmentListMessageSchema,
      payload,
      response: adjustmentListResponseSchema,
    });
  }

  @Get(':adjustmentId')
  @ApiOperation({ summary: 'One adjustment document' })
  async get(
    @Param('adjustmentId', new Pipe(adjustmentId)) adjustmentId: string,
  ): Promise<{ adjustment: AdjustmentSnapshot }> {
    const payload: AdjustmentGetMessage = { adjustmentId };
    const response = await this.rpc.call<AdjustmentGetResponse>({
      queue: INVENTORY_ADJUSTMENTS_GET_RPC,
      request: adjustmentGetMessageSchema,
      payload,
      response: adjustmentGetResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { adjustment: response.adjustment };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a DRAFT adjustment' })
  @ApiBody({
    schema: zodBodySchema(createBodySchema),
    examples: { opening: { summary: 'Go-live count', value: OPENING_EXAMPLE } },
  })
  @ApiResponse({ status: 201, description: 'The draft' })
  async create(
    @Body(new Pipe(createBodySchema)) body: z.infer<typeof createBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ adjustment: AdjustmentSnapshot }> {
    const payload: AdjustmentCreateMessage = {
      ...body,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<AdjustmentCreateResponse>({
      queue: INVENTORY_ADJUSTMENTS_CREATE_RPC,
      request: adjustmentCreateMessageSchema,
      payload,
      response: adjustmentCreateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { adjustment: response.adjustment };
  }

  @ApiBody({ schema: zodBodySchema(updateBodySchema) })
  @Patch(':adjustmentId')
  @ApiOperation({ summary: 'Edit a DRAFT (versioned)' })
  async update(
    @Param('adjustmentId', new Pipe(adjustmentId)) adjustmentId: string,
    @Body(new Pipe(updateBodySchema)) body: z.infer<typeof updateBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ adjustment: AdjustmentSnapshot }> {
    const payload: AdjustmentUpdateMessage = {
      ...body,
      adjustmentId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<AdjustmentUpdateResponse>({
      queue: INVENTORY_ADJUSTMENTS_UPDATE_RPC,
      request: adjustmentUpdateMessageSchema,
      payload,
      response: adjustmentUpdateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { adjustment: response.adjustment };
  }

  @Post(':adjustmentId/confirm')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Confirm: capture balances and write the movements',
    description:
      '422 invalid_movement for a bad delta, 422 insufficient_stock with the ' +
      'engine’s shortages when the items forbid the result.',
  })
  async confirm(
    @Param('adjustmentId', new Pipe(adjustmentId)) adjustmentId: string,
    @Body(new Pipe(confirmBodySchema))
    body: z.infer<typeof confirmBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ adjustment: AdjustmentSnapshot }> {
    const payload: AdjustmentConfirmMessage = {
      ...body,
      adjustmentId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<AdjustmentConfirmResponse>({
      queue: INVENTORY_ADJUSTMENTS_CONFIRM_RPC,
      request: adjustmentConfirmMessageSchema,
      payload,
      response: adjustmentConfirmResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { adjustment: response.adjustment };
  }

  @Post(':adjustmentId/cancel')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Cancel a confirmed or draft adjustment' })
  async cancel(
    @Param('adjustmentId', new Pipe(adjustmentId)) adjustmentId: string,
    @Body(new Pipe(cancelBodySchema))
    body: z.infer<typeof cancelBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ adjustment: AdjustmentSnapshot }> {
    const payload: AdjustmentCancelMessage = {
      ...body,
      adjustmentId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<AdjustmentCancelResponse>({
      queue: INVENTORY_ADJUSTMENTS_CANCEL_RPC,
      request: adjustmentCancelMessageSchema,
      payload,
      response: adjustmentCancelResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { adjustment: response.adjustment };
  }
}

export { adjustmentSnapshotSchema };
