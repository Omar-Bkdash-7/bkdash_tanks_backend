import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { z } from 'zod';
import {
  FINANCE_EXCHANGE_RATES_CURRENT_RPC,
  FINANCE_EXCHANGE_RATES_HISTORY_RPC,
  FINANCE_EXCHANGE_RATES_SET_RPC,
  exchangeRateHistoryRowSchema,
  exchangeRateSnapshotSchema,
  financeCurrencySchema,
  financeExchangeRateSetMessageSchema,
  financeExchangeRateSetResponseSchema,
  financeExchangeRatesCurrentMessageSchema,
  financeExchangeRatesCurrentResponseSchema,
  financeExchangeRatesHistoryMessageSchema,
  financeExchangeRatesHistoryResponseSchema,
  type AccessTokenClaims,
  type ExchangeRateSnapshot,
  type FinanceExchangeRateSetMessage,
  type FinanceExchangeRateSetResponse,
  type FinanceExchangeRatesCurrentResponse,
  type FinanceExchangeRatesHistoryResponse,
} from '@bkdash/contracts';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC, EXCHANGE_RATES } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import type { ExchangeRateCache } from './exchange-rates.js';
import { actorOf } from '../identity/identity.request-context.js';
import { throwRefusal } from '../http/refusals.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';
import { zodBodySchema } from '../http/api-schema.js';

/**
 * The official exchange rates (M5.6's finance data, M7.6's missing surface):
 * `/v1/exchange-rates`.
 *
 * The rate is finance's (`10-finance.md` `exchange_rates`: base units per one
 * unit of the currency, current = the latest row with `effectiveAt <= now`).
 * The gateway already keeps a cache of it for the deviation warning; these
 * routes expose the same value to the app so an entry screen can prefill the
 * official rate instead of asking the user to remember it, and so an
 * authorised user can set today's rate without a database client.
 *
 * The base currency has no rate of its own — it is worth one of itself — so
 * setting one is refused as 422 `base_currency`.
 */

const createBodySchema = financeExchangeRateSetMessageSchema.omit({ actor: true });

const currentResponseSchema = z
  .object({
    baseCurrency: financeCurrencySchema,
    rates: z.array(exchangeRateSnapshotSchema),
  })
  .strict();

const historyResponseSchema = z
  .object({
    baseCurrency: financeCurrencySchema,
    rates: z.array(exchangeRateHistoryRowSchema),
    nextCursor: z.string().nullable(),
  })
  .strict();

const setResponseSchema = z.object({ rate: exchangeRateSnapshotSchema }).strict();

/**
 * The history query as it arrives over HTTP.
 *
 * `?limit=50` is a STRING on the query string, and the message schema is not
 * the place to coerce it: the same schema validates the broker payload, where
 * `limit` is already a number. Piping the message schema straight into
 * `@Query` therefore refused every page that named a size as `400
 * query_validation`, so the documented `limit` was unusable over HTTP.
 * The object below is the HTTP twin (the accounts list has the same shape);
 * its `superRefine` runs the message schema over the coerced value, so the
 * `from`/`to` window rule and the foreign-cursor rule exist once, in
 * `@bkdash/contracts`, and a new rule there applies here without a copy.
 */
const historyQuerySchema = z
  .object({
    currency: financeCurrencySchema.optional(),
    from: z.iso.datetime().optional(),
    to: z.iso.datetime().optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    cursor: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((query, context) => {
    const verdict = financeExchangeRatesHistoryMessageSchema.safeParse(query);
    if (verdict.success) return;
    for (const issue of verdict.error.issues) {
      context.addIssue({
        code: 'custom',
        message: issue.message,
        path: issue.path,
      });
    }
  });

const RATE_EXAMPLE = {
  currency: 'USD',
  rate: '12500',
  effectiveAt: '2026-11-28T09:00:00.000Z',
};

@ApiTags('finance')
@ApiBearerAuth('authAccessToken')
@Controller('exchange-rates')
export class ExchangeRatesController {
  constructor(
    @Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort,
    @Inject(EXCHANGE_RATES) private readonly cache: ExchangeRateCache,
  ) {}

  /**
   * The log lives on its own path, not on the collection: `GET
   * /exchange-rates` already answered "the current rate per currency" and is
   * published, so changing its body would be a breaking contract change that
   * the drift gate refuses. `GET /exchange-rates/current` is the name P0.3
   * gives that answer, and is served as an alias below.
   */
  @Get('history')
  @RequirePermissions('finance:read')
  @ApiOperation({
    summary: 'The rate log, newest first, keyset-paged',
    description:
      'Every recorded rate, newest `effectiveAt` first, including a row whose ' +
      'instant is still in the future (a queued rate is a fact the finance ' +
      'screen must show; `current` is the route that filters to now). ' +
      '`from`/`to` bound `effectiveAt` inclusively, `currency` narrows to one ' +
      'currency, `limit` is capped at 200. `nextCursor: null` means the last ' +
      'page; otherwise send the cursor back as `cursor`. The cursor is a ' +
      'keyset (`effectiveAt`, then id), not an offset, so a rate entered ' +
      'between two pages can neither duplicate nor skip a row. `from` after ' +
      '`to` or a cursor this route did not issue is `400 body_validation`.',
  })
  // P0.1: every parameter names its type. An `@ApiQuery` without `schema`
  // publishes `schema: {}`, which a client generator cannot type — it skipped
  // this operation entirely (P2.1). A query string always carries strings.
  @ApiQuery({ name: 'currency', required: false, schema: { type: 'string' }, description: 'Only this currency.' })
  @ApiQuery({ name: 'from', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Inclusive lower bound on `effectiveAt` (ISO 8601).' })
  @ApiQuery({ name: 'to', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Inclusive upper bound on `effectiveAt` (ISO 8601).' })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
  })
  @ApiQuery({ name: 'cursor', required: false, schema: { type: 'string' }, description: 'The `nextCursor` of the previous page.' })
  @ApiOkResponse({ schema: zodBodySchema(historyResponseSchema) })
  async history(
    @Query(new ZodValidationPipe(historyQuerySchema))
    query: z.infer<typeof historyQuerySchema>,
  ): Promise<Omit<FinanceExchangeRatesHistoryResponse, 'ok'>> {
    const response = await this.rpc.call<FinanceExchangeRatesHistoryResponse>({
      queue: FINANCE_EXCHANGE_RATES_HISTORY_RPC,
      request: financeExchangeRatesHistoryMessageSchema,
      payload: query,
      response: financeExchangeRatesHistoryResponseSchema,
    });
    return {
      baseCurrency: response.baseCurrency,
      rates: response.rates,
      nextCursor: response.nextCursor,
    };
  }

  @Get()
  @RequirePermissions('finance:read')
  @ApiOperation({
    summary: 'Read the current official exchange rate per currency',
    description:
      'Base units per one unit of each non-base currency, with the base ' +
      'currency named so the caller never has to guess what 1 means. ' +
      '`current` is the latest row that has taken effect; a future-dated rate ' +
      'is visible in the history below but does not price anything until its ' +
      'instant arrives.',
  })
  @ApiOkResponse({ schema: zodBodySchema(currentResponseSchema) })
  async current(
    @Query(new ZodValidationPipe(financeExchangeRatesCurrentMessageSchema))
    query: z.infer<typeof financeExchangeRatesCurrentMessageSchema>,
  ): Promise<Omit<FinanceExchangeRatesCurrentResponse, 'ok'>> {
    const response = await this.rpc.call<FinanceExchangeRatesCurrentResponse>({
      queue: FINANCE_EXCHANGE_RATES_CURRENT_RPC,
      request: financeExchangeRatesCurrentMessageSchema,
      payload: query,
      response: financeExchangeRatesCurrentResponseSchema,
    });
    return { baseCurrency: response.baseCurrency, rates: response.rates };
  }

  /**
   * P0.3 names the current-rate read `/exchange-rates/current`. It is served
   * as an alias of the collection path so both names answer the same thing,
   * with the same permission, from one query.
   */
  @Get('current')
  @RequirePermissions('finance:read')
  @ApiOperation({
    summary: 'The current rate per currency (alias of GET /exchange-rates)',
    description:
      'Same answer, same permission as `GET /exchange-rates`; this path is ' +
      'the name P0.3 gives the current-rate read. Use it for new clients.',
  })
  @ApiOkResponse({ schema: zodBodySchema(currentResponseSchema) })
  async currentAlias(
    @Query(new ZodValidationPipe(financeExchangeRatesCurrentMessageSchema))
    query: z.infer<typeof financeExchangeRatesCurrentMessageSchema>,
  ): Promise<Omit<FinanceExchangeRatesCurrentResponse, 'ok'>> {
    return this.current(query);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('rates:write')
  @ApiOperation({
    summary: 'Record the official exchange rate',
    description:
      'A new row effective from `effectiveAt` (default: now); the previous ' +
      'rate stays readable as the current one until then. Refused 422 ' +
      'base_currency for the base currency, a bad rate is 400 ' +
      'body_validation.',
  })
  @ApiBody({
    schema: zodBodySchema(createBodySchema),
    examples: { usd: { summary: 'Today’s USD rate', value: RATE_EXAMPLE } },
  })
  @ApiCreatedResponse({ schema: zodBodySchema(setResponseSchema) })
  @ApiResponse({ status: 422, description: 'base_currency' })
  async set(
    @Body(new ZodValidationPipe(createBodySchema))
    body: z.infer<typeof createBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ rate: ExchangeRateSnapshot }> {
    const payload: FinanceExchangeRateSetMessage = {
      ...body,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<FinanceExchangeRateSetResponse>({
      queue: FINANCE_EXCHANGE_RATES_SET_RPC,
      request: financeExchangeRateSetMessageSchema,
      payload,
      response: financeExchangeRateSetResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    // Keep the deviation warning honest immediately, instead of waiting for
    // the `finance.exchange-rate.updated` consumer to come round.
    this.cache.set(response.rate.currency, response.rate.rate);
    return { rate: response.rate };
  }
}
