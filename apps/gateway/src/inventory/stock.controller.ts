import { Body, Controller, Get, Inject, Post, Query } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { z } from 'zod';
import {
  INVENTORY_AVAILABILITY_CHECK_RPC,
  INVENTORY_STOCK_BALANCES_LIST_RPC,
  INVENTORY_STOCK_LEDGER_LIST_RPC,
  availabilityCheckMessageSchema,
  availabilityCheckResponseSchema,
  balancesListMessageSchema,
  balancesListResponseSchema,
  businessDateSchema,
  itemTypeSchema,
  ledgerListMessageSchema,
  ledgerListResponseSchema,
  ledgerSortSchema,
  movementTypeSchema,
  stockSourceTypeSchema,
  type AccessTokenClaims,
  type AvailabilityCheckMessage,
  type AvailabilityCheckResponse,
  type BalancesListMessage,
  type BalancesListResponse,
  type LedgerListMessage,
  type LedgerListResponse,
} from '@bkdash/contracts';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { zodBodySchema } from '../http/api-schema.js';
import { throwRefusal } from '../http/refusals.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';

/**
 * The stock read routes (M2.11, 05-inventory.md): `/v1/stock/balances`,
 * `/v1/stock/ledger` and the advisory `/v1/stock/availability`.
 *
 * COST VISIBILITY: the gateway forwards the token's permission claims in the
 * message's `permissions` field; inventory shapes the answer, so
 * `avgCostBase`, `valueBase`, `unitCostBase` and `avgCostAfter` are ABSENT
 * (not null) without `costs:read`. The gateway never adds or removes them —
 * one rule, in the service that owns the numbers (ADR-025).
 */

const balancesQuerySchema = z
  .object({
    search: z.string().trim().min(1).max(120).optional(),
    type: itemTypeSchema.optional(),
    categoryId: z.uuid().optional(),
    lowStockOnly: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

const ledgerQuerySchema = z
  .object({
    itemId: z.uuid().optional(),
    type: movementTypeSchema.optional(),
    sourceType: stockSourceTypeSchema.optional(),
    sourceId: z.uuid().optional(),
    from: businessDateSchema.optional(),
    to: businessDateSchema.optional(),
    sort: ledgerSortSchema.default('occurredAt_desc'),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    offset: z.coerce.number().int().min(0).default(0),
    cursor: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((query, context) => {
    const verdict = ledgerListMessageSchema.safeParse({
      ...query,
      permissions: [],
    });
    if (verdict.success) return;
    for (const issue of verdict.error.issues) {
      context.addIssue({
        code: 'custom',
        message: issue.message,
        path: issue.path,
      });
    }
  });

const availabilityBodySchema = z
  .object({
    lines: z
      .array(z.object({ itemId: z.uuid(), quantity: z.string() }).strict())
      .min(1)
      .max(200),
  })
  .strict();

@ApiTags('stock')
@ApiBearerAuth('authAccessToken')
@Controller('stock')
export class StockController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Get('balances')
  @RequirePermissions('inventory:read')
  @ApiOperation({
    summary: 'Balances with available = onHand - reserved',
    description: 'Cost fields appear only for a caller holding costs:read.',
  })
  @ApiResponse({
    status: 200,
    description: 'The page',
    schema: {
      // The model comes from the reply schema minus `ok`; the example stays.
      ...zodBodySchema(balancesListResponseSchema.omit({ ok: true })),
      example: {
        balances: [
          {
            itemId: '018f0000-0000-7cc2-9d3e-0000000000a1',
            sku: 'TANK-1000-L',
            name: 'Tank 1000 L',
            nameEn: null,
            type: 'FINISHED_GOOD',
            unitCode: 'PCS',
            unitName: 'Piece',
            onHand: '10',
            reserved: '0',
            available: '10',
            minStockLevel: '2',
            lowStock: false,
            lastMovementAt: '2026-11-30T09:15:00.000Z',
            avgCostBase: '150000',
            valueBase: '1500000',
          },
        ],
        total: 1,
        limit: 50,
        offset: 0,
        costsVisible: true,
      },
    },
  })
  async balances(
    @Query(new ZodValidationPipe(balancesQuerySchema))
    query: z.infer<typeof balancesQuerySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<Omit<BalancesListResponse, 'ok'>> {
    const payload: BalancesListMessage = {
      ...query,
      lowStockOnly: query.lowStockOnly ?? false,
      permissions: claims?.permissions ?? [],
    };
    return this.rpc.callWithoutOk<BalancesListResponse>({
      queue: INVENTORY_STOCK_BALANCES_LIST_RPC,
      request: balancesListMessageSchema,
      payload,
      response: balancesListResponseSchema,
    });
  }

  @Get('ledger')
  @RequirePermissions('inventory:read')
  @ApiOperation({
    summary: 'The append-only stock history',
    description:
      'Newest `occurredAt` first by default; `sort=occurredAt_asc` reverses it. ' +
      '`limit` is capped at 100. Send the previous `nextCursor` back as ' +
      '`cursor` for a keyset page instead of a deep `offset`; `nextCursor: null` ' +
      'means the last page. `cursor` cannot be combined with `offset`.',
  })
  @ApiQuery({
    name: 'sort',
    required: false,
    schema: {
      type: 'string',
      enum: ['occurredAt_desc', 'occurredAt_asc'],
      default: 'occurredAt_desc',
    },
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
  @ApiQuery({
    name: 'cursor',
    required: false,
    schema: { type: 'string' },
    description: 'The `nextCursor` of the previous page.',
  })
  async ledger(
    @Query(new ZodValidationPipe(ledgerQuerySchema))
    query: z.infer<typeof ledgerQuerySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<Omit<LedgerListResponse, 'ok'>> {
    const payload: LedgerListMessage = {
      ...query,
      permissions: claims?.permissions ?? [],
    };
    return this.rpc.callWithoutOk<LedgerListResponse>({
      queue: INVENTORY_STOCK_LEDGER_LIST_RPC,
      request: ledgerListMessageSchema,
      payload,
      response: ledgerListResponseSchema,
    });
  }

  @ApiBody({ schema: zodBodySchema(availabilityBodySchema) })
  @Post('availability')
  @RequirePermissions('inventory:read')
  @ApiOperation({
    summary: 'Advisory availability check',
    description:
      'Never a reservation: the final decision belongs to inventory at ' +
      'confirmation time (12-events.md).',
  })
  async availability(
    @Body(new ZodValidationPipe(availabilityBodySchema))
    body: z.infer<typeof availabilityBodySchema>,
  ): Promise<Omit<AvailabilityCheckResponse & { ok: true }, 'ok'>> {
    const response = await this.rpc.call<AvailabilityCheckResponse>({
      queue: INVENTORY_AVAILABILITY_CHECK_RPC,
      request: availabilityCheckMessageSchema,
      payload: body satisfies AvailabilityCheckMessage,
      response: availabilityCheckResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return {
      lines: response.lines,
      allSufficient: response.allSufficient,
    };
  }
}
