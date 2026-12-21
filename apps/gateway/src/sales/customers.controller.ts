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
  SALES_CUSTOMERS_APPROVE_RPC,
  SALES_CUSTOMERS_CREATE_RPC,
  SALES_CUSTOMERS_EXPOSURE_RPC,
  SALES_CUSTOMERS_GET_RPC,
  SALES_CUSTOMERS_LIST_RPC,
  SALES_CUSTOMERS_MERGE_RPC,
  SALES_CUSTOMERS_OPENING_BALANCE_RPC,
  SALES_CUSTOMERS_STATEMENT_RPC,
  SALES_CUSTOMERS_UPDATE_RPC,
  customerApproveMessageSchema,
  customerApproveResponseSchema,
  customerCreateMessageSchema,
  customerCreateResponseSchema,
  customerGetMessageSchema,
  customerGetResponseSchema,
  customerMergeMessageSchema,
  customerMergeResponseSchema,
  customerSnapshotSchema,
  customerStatusSchema,
  customerTypeSchema,
  customerUpdateMessageSchema,
  customerUpdateResponseSchema,
  customersListMessageSchema,
  customersListResponseSchema,
  salesCurrencySchema,
  salesExposureMessageSchema,
  salesExposureResponseSchema,
  salesOpeningBalanceMessageSchema,
  salesOpeningBalanceResponseSchema,
  decodeStatementCursor,
  salesStatementFormatSchema,
  salesStatementMessageSchema,
  salesStatementResponseSchema,
  type AccessTokenClaims,
  type CustomerApproveMessage,
  type CustomerApproveResponse,
  type CustomerCreateMessage,
  type CustomerCreateResponse,
  type CustomerGetMessage,
  type CustomerGetResponse,
  type CustomerMergeMessage,
  type CustomerMergeResponse,
  type CustomerSnapshot,
  type CustomerUpdateMessage,
  type CustomerUpdateResponse,
  type CustomersListMessage,
  type CustomersListResponse,
  type SalesExposureMessage,
  type SalesExposureResponse,
  type SalesOpeningBalanceMessage,
  type SalesOpeningBalanceResponse,
  type SalesStatementEntry,
  type SalesStatementMessage,
  type SalesStatementResponse,
} from '@bkdash/contracts';
import { CONFIG, type AppConfig } from '@bkdash/common';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC, EXCHANGE_RATES } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import type { ExchangeRateCache } from '../finance/exchange-rates.js';
import { actorOf } from '../identity/identity.request-context.js';
import { throwRefusal } from '../http/refusals.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';
import { zodBodySchema } from '../http/api-schema.js';

/**
 * The customer routes (M4.11, 08-sales.md and flow 5 of 13-flows.md):
 * `/v1/customers`.
 *
 * The bodies are the RPC messages minus the fields the gateway owns — the
 * actor from the verified JWT — so a route cannot be more permissive than the
 * contract it forwards to. Reading is `sales:read`; writing master data and
 * approving an account are `sales:write`.
 *
 * `GET /:id/statement` is the same document as the CSV export: `format=CSV`
 * returns the entries AND the rendered `csv` string, so a browser can download
 * exactly what it displayed.
 */

const customerIdSchema = z.uuid();

export const customersListQuerySchema = z
  .object({
    search: z.string().trim().min(1).max(120).optional(),
    type: customerTypeSchema.optional(),
    status: customerStatusSchema.optional(),
    priceListId: z.uuid().optional(),
    includeMerged: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .default(false),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

export const statementQuerySchema = z
  .object({
    currency: salesCurrencySchema,
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    format: salesStatementFormatSchema.default('JSON'),
    limit: z.coerce.number().int().min(1).max(500).optional(),
    cursor: z.string().min(1).optional(),
  })
  .strict()
  .refine(
    (query) =>
      query.cursor === undefined || decodeStatementCursor(query.cursor) !== null,
    { message: '`cursor` is not a value this route issued', path: ['cursor'] },
  );

const createBodySchema = customerCreateMessageSchema.omit({ actor: true });
const updateBodySchema = customerUpdateMessageSchema.omit({
  actor: true,
  customerId: true,
});
const approveBodySchema = customerApproveMessageSchema.omit({
  actor: true,
  customerId: true,
});
const mergeBodySchema = customerMergeMessageSchema.omit({
  actor: true,
  customerId: true,
});

/**
 * The go-live opening balance (flow 5 of 13-flows.md): the amount is signed —
 * positive is what the customer owes us — and the customer and the actor come
 * from the path and the token, never from the body.
 */
const openingBalanceBodySchema = salesOpeningBalanceMessageSchema.omit({
  actor: true,
  customerId: true,
});

const CUSTOMER_EXAMPLE = {
  code: 'C-1001',
  type: 'WHOLESALE',
  name: 'Al Noor Trading',
  phone: '0993111222',
  city: 'Damascus',
  paymentTermsDays: 30,
  creditLimitBase: '2000000',
};

@ApiTags('customers')
@ApiBearerAuth('authAccessToken')
@Controller('customers')
export class CustomersController {
  constructor(
    @Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort,
    @Inject(EXCHANGE_RATES) private readonly exchangeRates: ExchangeRateCache,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  @Get()
  @RequirePermissions('sales:read')
  @ApiOperation({
    summary: 'List customers',
    description: 'Merged records are hidden unless includeMerged=true.',
  })
  async list(
    @Query(new ZodValidationPipe(customersListQuerySchema))
    query: z.infer<typeof customersListQuerySchema>,
  ): Promise<Omit<CustomersListResponse, 'ok'>> {
    const payload: CustomersListMessage = query;
    return this.rpc.callWithoutOk<CustomersListResponse>({
      queue: SALES_CUSTOMERS_LIST_RPC,
      request: customersListMessageSchema,
      payload,
      response: customersListResponseSchema,
    });
  }

  @Get(':customerId')
  @RequirePermissions('sales:read')
  @ApiOperation({ summary: 'One customer' })
  async get(
    @Param('customerId', new ZodValidationPipe(customerIdSchema))
    customerId: string,
  ): Promise<{ customer: CustomerSnapshot }> {
    const payload: CustomerGetMessage = { customerId };
    const response = await this.rpc.call<CustomerGetResponse>({
      queue: SALES_CUSTOMERS_GET_RPC,
      request: customerGetMessageSchema,
      payload,
      response: customerGetResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { customer: response.customer };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('sales:write')
  @ApiOperation({
    summary: 'Create a customer',
    description:
      'Staff master data is usable at once (ACTIVE); self-registration is ' +
      'sales.customers.approve, not this route.',
  })
  @ApiBody({
    schema: zodBodySchema(createBodySchema),
    examples: { wholesaler: { summary: 'A wholesaler with terms', value: CUSTOMER_EXAMPLE } },
  })
  @ApiResponse({ status: 201, description: 'The customer' })
  @ApiResponse({ status: 409, description: 'duplicate_code / duplicate_user' })
  async create(
    @Body(new ZodValidationPipe(createBodySchema))
    body: z.infer<typeof createBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ customer: CustomerSnapshot }> {
    const payload: CustomerCreateMessage = { ...body, actor: actorOf(claims) };
    const response = await this.rpc.call<CustomerCreateResponse>({
      queue: SALES_CUSTOMERS_CREATE_RPC,
      request: customerCreateMessageSchema,
      payload,
      response: customerCreateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { customer: response.customer };
  }

  @Patch(':customerId')
  @RequirePermissions('sales:write')
  @ApiOperation({
    summary: 'Edit a customer',
    description: 'Absent = unchanged; null clears (the item-update convention).',
  })
  async update(
    @Param('customerId', new ZodValidationPipe(customerIdSchema))
    customerId: string,
    @Body(new ZodValidationPipe(updateBodySchema))
    body: z.infer<typeof updateBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ customer: CustomerSnapshot }> {
    const payload: CustomerUpdateMessage = {
      ...body,
      customerId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<CustomerUpdateResponse>({
      queue: SALES_CUSTOMERS_UPDATE_RPC,
      request: customerUpdateMessageSchema,
      payload,
      response: customerUpdateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { customer: response.customer };
  }

  @Post(':customerId/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('sales:write')
  @ApiOperation({
    summary: 'Approve a self-registered customer',
    description: 'The type and the price list are the staff decision (rule 6).',
  })
  async approve(
    @Param('customerId', new ZodValidationPipe(customerIdSchema))
    customerId: string,
    @Body(new ZodValidationPipe(approveBodySchema))
    body: z.infer<typeof approveBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ customer: CustomerSnapshot }> {
    const payload: CustomerApproveMessage = {
      ...body,
      customerId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<CustomerApproveResponse>({
      queue: SALES_CUSTOMERS_APPROVE_RPC,
      request: customerApproveMessageSchema,
      payload,
      response: customerApproveResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { customer: response.customer };
  }

  @Post(':customerId/merge')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('sales:write')
  @ApiOperation({
    summary: 'Merge this customer into another',
    description:
      'The account moves to the target and this record stays a MERGED tombstone.',
  })
  async merge(
    @Param('customerId', new ZodValidationPipe(customerIdSchema))
    customerId: string,
    @Body(new ZodValidationPipe(mergeBodySchema))
    body: z.infer<typeof mergeBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ customer: CustomerSnapshot; merged: CustomerSnapshot }> {
    const payload: CustomerMergeMessage = {
      ...body,
      customerId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<CustomerMergeResponse>({
      queue: SALES_CUSTOMERS_MERGE_RPC,
      request: customerMergeMessageSchema,
      payload,
      response: customerMergeResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { customer: response.customer, merged: response.merged };
  }

  @Post(':customerId/opening-balance')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('sales:write')
  @ApiOperation({
    summary: 'Enter the go-live opening balance of one currency',
    description:
      'One OPENING_BALANCE entry per (customer, currency) on the go-live ' +
      'business date — never a fake invoice (02-conventions.md). The amount is ' +
      'signed: positive is what the customer owes us. 409 already_opened when ' +
      'it was entered before, 409 entries_exist when the ledger already moved ' +
      'and the caller did not say allowNonEmpty.',
  })
  @ApiResponse({ status: 201, description: 'The entry' })
  @ApiResponse({ status: 404, description: 'customer_not_found' })
  @ApiResponse({ status: 409, description: 'already_opened / entries_exist' })
  @ApiResponse({ status: 422, description: 'invalid_currency / invalid_fx_rate' })
  async openingBalance(
    @Param('customerId', new ZodValidationPipe(customerIdSchema))
    customerId: string,
    @Body(new ZodValidationPipe(openingBalanceBodySchema))
    body: z.infer<typeof openingBalanceBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ entry: SalesStatementEntry }> {
    const payload: SalesOpeningBalanceMessage = {
      ...body,
      customerId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<SalesOpeningBalanceResponse>({
      queue: SALES_CUSTOMERS_OPENING_BALANCE_RPC,
      request: salesOpeningBalanceMessageSchema,
      payload,
      response: salesOpeningBalanceResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { entry: response.entry };
  }

  /**
   * P0.6: the exposure an order guard applies, readable before an order is
   * attempted. The rate is the gateway's cached official one — never a query
   * parameter — so two callers cannot get two answers for the same ledger.
   */
  @Get(':customerId/exposure')
  @RequirePermissions('sales:read')
  @ApiParam({ name: 'customerId', format: 'uuid' })
  @ApiOperation({
    summary: 'A customer’s credit exposure, in base currency',
    description:
      'The customer’s balances per currency, converted to base with the ' +
      'deployment’s official rate for the secondary currency; `fxRate` in the ' +
      'answer is the rate that was used and is `null` when no secondary ' +
      'balance exists. `exposureBase` is the balances in base, ' +
      '`creditLimitBase - exposureBase` is the headroom (`null` = no limit, ' +
      '`0` = cash only), and `overLimit` is the same verdict the order guard ' +
      'applies. **As of now**: the ledger is read at the moment of the call, ' +
      'so the figure moves with every invoice and payment.',
  })
  @ApiResponse({ status: 200, description: 'The exposure (and the rate used)' })
  @ApiResponse({ status: 404, description: 'customer_not_found' })
  @ApiResponse({
    status: 422,
    description: 'missing_fx_rate | invalid_fx_rate — the gateway holds no official rate',
  })
  async exposure(
    @Param('customerId', new ZodValidationPipe(customerIdSchema))
    customerId: string,
  ): Promise<Omit<SalesExposureResponse, 'ok'>> {
    const rate = this.exchangeRates.official(this.config.secondaryCurrency);
    const fxRate = rate === undefined ? undefined : rate.toFixed(6);
    const payload: SalesExposureMessage = {
      customerId,
      ...(fxRate === undefined ? {} : { fxRate }),
    };
    const response = await this.rpc.call<SalesExposureResponse>({
      queue: SALES_CUSTOMERS_EXPOSURE_RPC,
      request: salesExposureMessageSchema,
      payload,
      response: salesExposureResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return {
      fxRate: response.fxRate,
      customers: response.customers,
      totalExposureBase: response.totalExposureBase,
    };
  }

  @Get(':customerId/statement')
  @RequirePermissions('sales:read')
  @ApiOperation({
    summary: 'The customer statement of one currency',
    description:
      'openingBalance + the window entries = closingBalance, because the ' +
      'balance is the sum of the ledger. format=CSV also returns the rendered ' +
      'document in `csv`.',
  })
  @ApiResponse({ status: 200, description: 'The statement' })
  @ApiResponse({ status: 404, description: 'customer_not_found' })
  @ApiResponse({ status: 422, description: 'invalid_currency' })
  async statement(
    @Param('customerId', new ZodValidationPipe(customerIdSchema))
    customerId: string,
    @Query(new ZodValidationPipe(statementQuerySchema))
    query: z.infer<typeof statementQuerySchema>,
  ): Promise<Omit<SalesStatementResponse, 'ok'>> {
    const payload: SalesStatementMessage = { ...query, customerId };
    return this.rpc.callWithoutOk<SalesStatementResponse>({
      queue: SALES_CUSTOMERS_STATEMENT_RPC,
      request: salesStatementMessageSchema,
      payload,
      response: salesStatementResponseSchema,
    });
  }
}

export { customerSnapshotSchema };
