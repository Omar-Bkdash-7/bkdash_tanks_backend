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
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { z } from 'zod';
import {
  FINANCE_TRANSFERS_CREATE_RPC,
  FINANCE_TRANSFERS_GET_RPC,
  FINANCE_TRANSFERS_LIST_RPC,
  financeTransferCreateMessageSchema,
  financeTransferCreateResponseSchema,
  financeTransferGetMessageSchema,
  financeTransferGetResponseSchema,
  financeTransferSortSchema,
  financeTransfersListMessageSchema,
  financeTransfersListResponseSchema,
  transferStatusSchema,
  type AccessTokenClaims,
  type AccountTransferSnapshot,
  type FinanceTransferCreateMessage,
  type FinanceTransferCreateResponse,
  type FinanceTransferGetResponse,
  type FinanceTransfersListMessage,
  type FinanceTransfersListResponse,
} from '@bkdash/contracts';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { actorOf } from '../identity/identity.request-context.js';
import { throwRefusal } from '../http/refusals.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';

/**
 * The transfers and the currency exchange (M5.6's document, M5.10's route):
 * `/v1/transfers`. One transfer between two accounts writes two `TRANSFER`
 * entries in one transaction; between two currencies, finance derives the
 * second amount from the given (or the current official) rate rather than
 * trusting a client's arithmetic.
 *
 * Both directions are `finance:write` and `finance:read`: a transfer moves
 * money, so it is not a read.
 */

const transferIdSchema = z.uuid();

const createBodySchema = financeTransferCreateMessageSchema.omit({ actor: true });

/** The transfer list query as it arrives over HTTP (numbers are strings). */
const listQuerySchema = z
  .object({
    fromAccountId: z.uuid().optional(),
    toAccountId: z.uuid().optional(),
    status: transferStatusSchema.optional(),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    sort: financeTransferSortSchema.default('transferDate_desc'),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).default(0),
    cursor: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((query, context) => {
    const verdict = financeTransfersListMessageSchema.safeParse(query);
    if (verdict.success) return;
    for (const issue of verdict.error.issues) {
      context.addIssue({
        code: 'custom',
        message: issue.message,
        path: issue.path,
      });
    }
  });
type ListQuery = z.infer<typeof listQuerySchema>;

@ApiTags('finance')
@ApiBearerAuth('authAccessToken')
@Controller('transfers')
export class TransfersController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('finance:write')
  @ApiOperation({
    summary: 'Transfer between two accounts (a currency exchange when they differ)',
    description:
      'The second amount is derived: base-per-foreign rate, multiplied from the foreign side and divided the other way.',
  })
  async create(
    @Body(new ZodValidationPipe(createBodySchema))
    body: z.infer<typeof createBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ transfer: AccountTransferSnapshot }> {
    const payload: FinanceTransferCreateMessage = {
      ...body,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<FinanceTransferCreateResponse>({
      queue: FINANCE_TRANSFERS_CREATE_RPC,
      request: financeTransferCreateMessageSchema,
      payload,
      response: financeTransferCreateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { transfer: response.transfer };
  }

  /**
   * The transfer list a finance screen reads (P0.6): one page, newest first,
   * filtered by account, status and an inclusive date range.
   */
  @Get()
  @RequirePermissions('finance:read')
  @ApiOperation({
    summary: 'List transfers, newest first',
    description:
      'Paged; filter by either account, status and an inclusive `transferDate` ' +
      'range. `sort` picks transferDate_desc (default), transferDate_asc, ' +
      'amount_desc or amount_asc (the source `fromAmount`). Send the previous ' +
      '`nextCursor` back as `cursor` for a keyset page instead of a deep ' +
      '`offset`; `nextCursor: null` means the last page. `cursor` cannot be ' +
      'combined with `offset`. `total` counts the filtered rows.',
  })
  @ApiQuery({
    name: 'sort',
    required: false,
    schema: {
      type: 'string',
      enum: [
        'transferDate_desc',
        'transferDate_asc',
        'amount_desc',
        'amount_asc',
      ],
      default: 'transferDate_desc',
    },
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
  })
  @ApiQuery({
    name: 'offset',
    required: false,
    schema: { type: 'integer', minimum: 0, default: 0 },
  })
  @ApiQuery({
    name: 'cursor',
    required: false,
    schema: { type: 'string' },
    description: 'The `nextCursor` of the previous page.',
  })
  async list(
    @Query(new ZodValidationPipe(listQuerySchema)) query: ListQuery,
  ): Promise<Omit<FinanceTransfersListResponse, 'ok'>> {
    const payload: FinanceTransfersListMessage = query;
    const response = await this.rpc.call<FinanceTransfersListResponse>({
      queue: FINANCE_TRANSFERS_LIST_RPC,
      request: financeTransfersListMessageSchema,
      payload,
      response: financeTransfersListResponseSchema,
    });
    return {
      transfers: response.transfers,
      total: response.total,
      limit: response.limit,
      offset: response.offset,
      nextCursor: response.nextCursor ?? null,
    };
  }

  @Get(':transferId')
  @RequirePermissions('finance:read')
  @ApiOperation({ summary: 'Read one transfer' })
  async get(
    @Param('transferId', new ZodValidationPipe(transferIdSchema))
    transferId: string,
  ): Promise<{ transfer: AccountTransferSnapshot }> {
    const response = await this.rpc.call<FinanceTransferGetResponse>({
      queue: FINANCE_TRANSFERS_GET_RPC,
      request: financeTransferGetMessageSchema,
      payload: { transferId },
      response: financeTransferGetResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { transfer: response.transfer };
  }
}
