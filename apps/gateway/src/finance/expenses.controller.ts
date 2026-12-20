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
  FINANCE_EXPENSES_CREATE_RPC,
  FINANCE_EXPENSES_GET_RPC,
  FINANCE_EXPENSES_LIST_RPC,
  expenseStatusSchema,
  financeExpenseCreateMessageSchema,
  financeExpenseSortSchema,
  financeExpenseCreateResponseSchema,
  financeExpenseGetMessageSchema,
  financeExpenseGetResponseSchema,
  financeExpensesListMessageSchema,
  financeExpensesListResponseSchema,
  type AccessTokenClaims,
  type FinanceExpenseCreateMessage,
  type FinanceExpenseCreateResponse,
  type FinanceExpenseGetResponse,
  type FinanceExpensesListMessage,
  type FinanceExpensesListResponse,
  type ExpenseSnapshot,
} from '@bkdash/contracts';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { actorOf } from '../identity/identity.request-context.js';
import { throwRefusal } from '../http/refusals.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';

/**
 * The expenses (M5.10): `/v1/expenses`, the route a side cost is entered
 * through. Recording an expense posts its negative `EXPENSE` ledger entry on
 * the account's currency inside finance (10-finance.md rule 1), so this route
 * carries no arithmetic: it forwards the document, and the service refuses a
 * currency that does not match the account's (`currency_mismatch`).
 *
 * Writing is `finance:write`; reading one expense back is `finance:read`.
 */

const expenseIdSchema = z.uuid();

const createBodySchema = financeExpenseCreateMessageSchema.omit({ actor: true });

/** The expense list query as it arrives over HTTP (numbers are strings). */
const listQuerySchema = z
  .object({
    categoryId: z.uuid().optional(),
    accountId: z.uuid().optional(),
    status: expenseStatusSchema.optional(),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    sort: financeExpenseSortSchema.default('expenseDate_desc'),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).default(0),
    cursor: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((query, context) => {
    const verdict = financeExpensesListMessageSchema.safeParse(query);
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
@Controller('expenses')
export class ExpensesController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('finance:write')
  @ApiOperation({
    summary: 'Record an expense',
    description:
      'Posts a negative EXPENSE entry on the account in its currency; the base amount follows the given fxRate.',
  })
  async create(
    @Body(new ZodValidationPipe(createBodySchema))
    body: z.infer<typeof createBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ expense: ExpenseSnapshot }> {
    const payload: FinanceExpenseCreateMessage = {
      ...body,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<FinanceExpenseCreateResponse>({
      queue: FINANCE_EXPENSES_CREATE_RPC,
      request: financeExpenseCreateMessageSchema,
      payload,
      response: financeExpenseCreateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { expense: response.expense };
  }

  /**
   * The expense list a finance screen reads (P0.6): one page, newest first,
   * with the filters the ledger has — category, account, status, an inclusive
   * date range. `total` is the filtered count, so a pager can show real pages.
   */
  @Get()
  @RequirePermissions('finance:read')
  @ApiOperation({
    summary: 'List expenses, newest first',
    description:
      'Paged; filter by category, account, status and an inclusive date range. ' +
      '`sort` picks expenseDate_desc (default), expenseDate_asc, amount_desc or ' +
      'amount_asc. Send the previous `nextCursor` back as `cursor` for a keyset ' +
      'page instead of a deep `offset`; `nextCursor: null` means the last page. ' +
      '`cursor` cannot be combined with `offset`. `total` counts the filtered rows.',
  })
  @ApiQuery({
    name: 'sort',
    required: false,
    schema: {
      type: 'string',
      enum: [
        'expenseDate_desc',
        'expenseDate_asc',
        'amount_desc',
        'amount_asc',
      ],
      default: 'expenseDate_desc',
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
  ): Promise<Omit<FinanceExpensesListResponse, 'ok'>> {
    const payload: FinanceExpensesListMessage = query;
    const response = await this.rpc.call<FinanceExpensesListResponse>({
      queue: FINANCE_EXPENSES_LIST_RPC,
      request: financeExpensesListMessageSchema,
      payload,
      response: financeExpensesListResponseSchema,
    });
    return {
      expenses: response.expenses,
      total: response.total,
      limit: response.limit,
      offset: response.offset,
      nextCursor: response.nextCursor ?? null,
    };
  }

  @Get(':expenseId')
  @RequirePermissions('finance:read')
  @ApiOperation({ summary: 'Read one expense' })
  async get(
    @Param('expenseId', new ZodValidationPipe(expenseIdSchema))
    expenseId: string,
  ): Promise<{ expense: ExpenseSnapshot }> {
    const response = await this.rpc.call<FinanceExpenseGetResponse>({
      queue: FINANCE_EXPENSES_GET_RPC,
      request: financeExpenseGetMessageSchema,
      payload: { expenseId },
      response: financeExpenseGetResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { expense: response.expense };
  }
}
