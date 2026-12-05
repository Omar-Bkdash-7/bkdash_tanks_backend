import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiHeader,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { z } from 'zod';
import {
  SALES_RETURNS_CREATE_RPC,
  SALES_RETURNS_GET_RPC,
  SALES_RETURNS_LIST_RPC,
  SALES_RETURNS_RETRY_RPC,
  salesReturnCreateMessageSchema,
  salesReturnCreateResponseSchema,
  salesReturnGetMessageSchema,
  salesReturnGetResponseSchema,
  salesReturnRetryMessageSchema,
  salesReturnRetryResponseSchema,
  salesReturnSnapshotSchema,
  salesReturnStatusSchema,
  salesReturnInventoryStatusSchema,
  salesReturnsListMessageSchema,
  salesReturnsListResponseSchema,
  type AccessTokenClaims,
  type SalesReturnCreateMessage,
  type SalesReturnCreateResponse,
  type SalesReturnGetMessage,
  type SalesReturnGetResponse,
  type SalesReturnRetryMessage,
  type SalesReturnRetryResponse,
  type SalesReturnSnapshot,
  type SalesReturnsListMessage,
  type SalesReturnsListResponse,
} from '@bkdash/contracts';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { actorOf } from '../identity/identity.request-context.js';
import { throwRefusal } from '../http/refusals.js';
import { requiredKey } from '../http/idempotency-key.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';
import { zodBodySchema } from '../http/api-schema.js';

/**
 * The sales returns routes (M4.11 over M4.9): `/v1/returns`.
 *
 * A return is confirmed in the request that writes it — the credit must exist
 * the moment the goods come back — so there is no draft and no confirm route.
 * Two follow-ups exist: `POST /:id/retry` republishes a restock inventory
 * refused (`FAILED`, a person decides), and the monitor (`sales.returns.monitor`)
 * asks again about one nobody answered (`PENDING`, a CronJob decides).
 *
 * Writes need `sales:write`; the reads are `sales:read` and take the same
 * `customerId` hard scope as an invoice.
 */

const returnIdSchema = z.uuid();

const KEY_DESCRIPTION =
  'Same key + same body returns the first answer (409 key_conflict on a different body).';

export const returnsListQuerySchema = z
  .object({
    customerId: z.uuid().optional(),
    invoiceId: z.uuid().optional(),
    status: salesReturnStatusSchema.optional(),
    inventoryStatus: salesReturnInventoryStatusSchema.optional(),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

const createBodySchema = salesReturnCreateMessageSchema.omit({
  actor: true,
  idempotencyKey: true,
});

const RETURN_EXAMPLE = {
  invoiceId: '018f0000-0000-7cc2-9d3e-0000000000d1',
  reason: 'two cartons came back damaged',
  returnDate: '2026-04-05',
  lines: [
    {
      invoiceLineId: '018f0000-0000-7cc2-9d3e-0000000000b1',
      quantity: '2',
      condition: 'RESTOCK',
    },
  ],
};

@ApiTags('returns')
@ApiBearerAuth('authAccessToken')
@Controller('returns')
export class ReturnsController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Get()
  @RequirePermissions('sales:read')
  @ApiOperation({
    summary: 'List returns, newest first',
    description:
      'The retry screen asks for `inventoryStatus=FAILED`: those are the ' +
      'returns whose restock inventory refused, and `POST /:id/retry` is ' +
      'theirs. A PENDING row is one nobody answered yet — the monitor\'s job, ' +
      'not a person\'s.',
  })
  // P0.1: every parameter names its type. A query string always carries
  // strings, so the schema says so — a generated client cannot type `{}`.
  @ApiQuery({ name: 'customerId', required: false, schema: { type: 'string', format: 'uuid' } })
  @ApiQuery({ name: 'invoiceId', required: false, schema: { type: 'string', format: 'uuid' } })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: ['DRAFT', 'CONFIRMED', 'CANCELLED'],
    description: 'A return is written CONFIRMED; the other two are in the contract.',
  })
  @ApiQuery({
    name: 'inventoryStatus',
    required: false,
    enum: ['NOT_REQUIRED', 'PENDING', 'APPLIED', 'FAILED'],
    description:
      'NOT_REQUIRED: every line was SCRAP, so nothing was asked of inventory. ' +
      'FAILED: the restock was refused and can be retried.',
  })
  @ApiQuery({
    name: 'from',
    required: false,
    schema: { type: 'string', format: 'date', example: '2026-04-01' },
    description: 'returnDate on or after this business date (inclusive).',
  })
  @ApiQuery({
    name: 'to',
    required: false,
    schema: { type: 'string', format: 'date', example: '2026-04-30' },
    description: 'returnDate on or before this business date (inclusive).',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
  })
  @ApiQuery({
    name: 'offset',
    required: false,
    schema: { type: 'integer', minimum: 0, default: 0 },
  })
  @ApiResponse({
    status: 200,
    description: 'The page: { returns, total, limit, offset }, newest first',
  })
  @ApiResponse({ status: 400, description: 'Unknown status, bad uuid or bad page' })
  @ApiResponse({ status: 502, description: 'The sales service did not answer' })
  @ApiResponse({ status: 503, description: 'No broker connection' })
  async list(
    @Query(new ZodValidationPipe(returnsListQuerySchema))
    query: z.infer<typeof returnsListQuerySchema>,
  ): Promise<Omit<SalesReturnsListResponse, 'ok'>> {
    const payload: SalesReturnsListMessage = query;
    return this.rpc.callWithoutOk<SalesReturnsListResponse>({
      queue: SALES_RETURNS_LIST_RPC,
      request: salesReturnsListMessageSchema,
      payload,
      response: salesReturnsListResponseSchema,
    });
  }

  @Get(':returnId')
  @RequirePermissions('sales:read')
  @ApiParam({ name: 'returnId', format: 'uuid' })
  @ApiOperation({
    summary: 'One return with its lines and its inventory state',
    description:
      'What the retry screen renders: `status` (the document), ' +
      '`inventoryStatus` (whether the goods went back), the lines that were ' +
      'returned and `version` for the next write.',
  })
  @ApiResponse({
    status: 200,
    description: 'The return, the same shape the list carries',
  })
  @ApiResponse({ status: 400, description: 'returnId is not a uuid' })
  @ApiResponse({ status: 404, description: 'No such return' })
  @ApiResponse({ status: 502, description: 'The sales service did not answer' })
  @ApiResponse({ status: 503, description: 'No broker connection' })
  async get(
    @Param('returnId', new ZodValidationPipe(returnIdSchema))
    returnId: string,
  ): Promise<{ salesReturn: SalesReturnSnapshot }> {
    const payload: SalesReturnGetMessage = { returnId };
    const response = await this.rpc.call<SalesReturnGetResponse>({
      queue: SALES_RETURNS_GET_RPC,
      request: salesReturnGetMessageSchema,
      payload,
      response: salesReturnGetResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { salesReturn: response.salesReturn };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('sales:write')
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: KEY_DESCRIPTION,
    schema: { type: 'string', example: 'return-2026-04-05-001' },
  })
  @ApiOperation({
    summary: 'Confirm a return: credit the customer, restock the RESTOCK lines',
    description:
      'Each line names an invoice line, a quantity no larger than what is ' +
      'left, and RESTOCK or SCRAP. A SCRAP line moves no stock.',
  })
  @ApiBody({
    schema: zodBodySchema(createBodySchema),
    examples: {
      restock: { summary: 'Two cartons back to stock', value: RETURN_EXAMPLE },
    },
  })
  @ApiResponse({ status: 201, description: 'The CONFIRMED return' })
  @ApiResponse({ status: 422, description: 'exceeds_sold_quantity / missing_cost' })
  async create(
    @Body(new ZodValidationPipe(createBodySchema))
    body: z.infer<typeof createBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<{ salesReturn: SalesReturnSnapshot }> {
    const payload: SalesReturnCreateMessage = {
      ...body,
      idempotencyKey: requiredKey(idempotencyKey),
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<SalesReturnCreateResponse>({
      queue: SALES_RETURNS_CREATE_RPC,
      request: salesReturnCreateMessageSchema,
      payload,
      response: salesReturnCreateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { salesReturn: response.salesReturn };
  }

  @Post(':returnId/retry')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('sales:write')
  @ApiOperation({
    summary: 'Republish the restock of a return inventory refused',
    description:
      'Only a CONFIRMED return whose inventoryStatus is FAILED is retried. ' +
      'The credit is never touched: the movement key keeps the replay from ' +
      'restocking twice.',
  })
  @ApiResponse({ status: 200, description: 'The return, back to PENDING' })
  @ApiResponse({ status: 404, description: 'No such return' })
  @ApiResponse({ status: 409, description: 'not_failed — nothing to retry' })
  @ApiResponse({
    status: 422,
    description: 'nothing_to_restock — a return with no RESTOCK line',
  })
  @ApiResponse({ status: 502, description: 'The sales service did not answer' })
  @ApiResponse({ status: 503, description: 'No broker connection' })
  async retry(
    @Param('returnId', new ZodValidationPipe(returnIdSchema)) returnId: string,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ salesReturn: SalesReturnSnapshot }> {
    const payload: SalesReturnRetryMessage = {
      returnId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<SalesReturnRetryResponse>({
      queue: SALES_RETURNS_RETRY_RPC,
      request: salesReturnRetryMessageSchema,
      payload,
      response: salesReturnRetryResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { salesReturn: response.salesReturn };
  }
}

export { salesReturnSnapshotSchema };
