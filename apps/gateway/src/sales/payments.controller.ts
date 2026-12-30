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
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { z } from 'zod';
import {
  SALES_CASH_SALES_CREATE_RPC,
  SALES_PAYMENTS_CREATE_RPC,
  SALES_PAYMENTS_GET_RPC,
  SALES_PAYMENTS_LIST_RPC,
  SALES_PAYMENTS_VOID_RPC,
  cashSaleCreateMessageSchema,
  cashSaleCreateResponseSchema,
  paymentDocStatusSchema,
  salesPaymentCreateMessageSchema,
  salesPaymentCreateResponseSchema,
  salesPaymentGetMessageSchema,
  salesPaymentGetResponseSchema,
  salesPaymentSnapshotSchema,
  salesPaymentVoidMessageSchema,
  salesPaymentVoidResponseSchema,
  salesPaymentsListMessageSchema,
  salesPaymentsListResponseSchema,
  type AccessTokenClaims,
  type CashSaleCreateMessage,
  type CashSaleCreateResponse,
  type SalesPaymentCreateMessage,
  type SalesPaymentCreateResponse,
  type SalesPaymentGetMessage,
  type SalesPaymentGetResponse,
  type SalesPaymentSnapshot,
  type SalesPaymentVoidMessage,
  type SalesPaymentVoidResponse,
  type SalesPaymentsListMessage,
  type SalesPaymentsListResponse,
} from '@bkdash/contracts';
import { CONFIG, type AppConfig } from '@bkdash/common';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC, EXCHANGE_RATES } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import type { ExchangeRateCache } from '../finance/exchange-rates.js';
import { actorOf } from '../identity/identity.request-context.js';
import { throwRefusal } from '../http/refusals.js';
import { requiredKey } from '../http/idempotency-key.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';
import { zodBodySchema } from '../http/api-schema.js';
import { conversionRateOf, defaultDocumentFxRate } from './pricing-rates.js';

/**
 * The receipt routes (M4.11, 08-sales.md rules 2 and 3, flow 4 of
 * 13-flows.md): `/v1/payments`.
 *
 * Money coming in needs `sales:pay`. A receipt has two sides — the tender
 * (what was handed over, its currency and its rate to BASE) and the settle
 * side (the debt it clears) — and what no invoice absorbs stays a customer
 * credit. `POST /cash-sale` is rule 2's counter sale: one request writes the
 * invoice, submits it to inventory and settles it in full.
 */

const paymentIdSchema = z.uuid();

const KEY_DESCRIPTION =
  'Same key + same body returns the first answer (409 key_conflict on a different body).';

export const paymentsListQuerySchema = z
  .object({
    customerId: z.uuid().optional(),
    status: paymentDocStatusSchema.optional(),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

const createBodySchema = salesPaymentCreateMessageSchema.omit({
  actor: true,
  idempotencyKey: true,
});
const voidBodySchema = salesPaymentVoidMessageSchema.omit({
  actor: true,
  paymentId: true,
  idempotencyKey: true,
});
const cashSaleBodySchema = cashSaleCreateMessageSchema.omit({
  actor: true,
  idempotencyKey: true,
  conversionRate: true,
});

const PAYMENT_EXAMPLE = {
  customerId: '018f0000-0000-7cc2-9d3e-0000000000c1',
  tenderCurrency: 'USD',
  tenderAmount: '100',
  fxRate: '15000',
  settleCurrency: 'SYP',
  settleAmount: '1500000',
  method: 'CASH',
};

@ApiTags('payments')
@ApiBearerAuth('authAccessToken')
@Controller('payments')
export class SalesPaymentsController {
  constructor(
    @Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort,
    @Inject(EXCHANGE_RATES) private readonly exchangeRates: ExchangeRateCache,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  @Get()
  @RequirePermissions('sales:read')
  @ApiOperation({ summary: 'List receipts' })
  async list(
    @Query(new ZodValidationPipe(paymentsListQuerySchema))
    query: z.infer<typeof paymentsListQuerySchema>,
  ): Promise<Omit<SalesPaymentsListResponse, 'ok'>> {
    const payload: SalesPaymentsListMessage = query;
    return this.rpc.callWithoutOk<SalesPaymentsListResponse>({
      queue: SALES_PAYMENTS_LIST_RPC,
      request: salesPaymentsListMessageSchema,
      payload,
      response: salesPaymentsListResponseSchema,
    });
  }

  @Get(':paymentId')
  @RequirePermissions('sales:read')
  @ApiOperation({ summary: 'One receipt with its allocations' })
  async get(
    @Param('paymentId', new ZodValidationPipe(paymentIdSchema))
    paymentId: string,
  ): Promise<{ payment: SalesPaymentSnapshot }> {
    const payload: SalesPaymentGetMessage = { paymentId };
    const response = await this.rpc.call<SalesPaymentGetResponse>({
      queue: SALES_PAYMENTS_GET_RPC,
      request: salesPaymentGetMessageSchema,
      payload,
      response: salesPaymentGetResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { payment: response.payment };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('sales:pay')
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description: KEY_DESCRIPTION,
    schema: { type: 'string', example: 'rct-2026-04-10-001' },
  })
  @ApiOperation({
    summary: 'Record a receipt and allocate it',
    description:
      'Without allocations the oldest due invoices are paid first; a surplus ' +
      'stays a customer credit.',
  })
  @ApiBody({
    schema: zodBodySchema(createBodySchema),
    examples: {
      twoCurrencies: { summary: '100 USD settles 1,500,000 SYP', value: PAYMENT_EXAMPLE },
    },
  })
  @ApiResponse({ status: 201, description: 'The receipt and its allocations' })
  async create(
    @Body(new ZodValidationPipe(createBodySchema))
    body: z.infer<typeof createBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<{ payment: SalesPaymentSnapshot }> {
    const payload: SalesPaymentCreateMessage = {
      ...body,
      actor: actorOf(claims),
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    };
    const response = await this.rpc.call<SalesPaymentCreateResponse>({
      queue: SALES_PAYMENTS_CREATE_RPC,
      request: salesPaymentCreateMessageSchema,
      payload,
      response: salesPaymentCreateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { payment: response.payment };
  }

  @Post(':paymentId/void')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('sales:pay')
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description: KEY_DESCRIPTION,
    schema: { type: 'string', example: 'void-2026-04-11-001' },
  })
  @ApiOperation({
    summary: 'Void with a reversing entry and free the invoices',
  })
  async void(
    @Param('paymentId', new ZodValidationPipe(paymentIdSchema))
    paymentId: string,
    @Body(new ZodValidationPipe(voidBodySchema))
    body: z.infer<typeof voidBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<{ payment: SalesPaymentSnapshot }> {
    const payload: SalesPaymentVoidMessage = {
      ...body,
      paymentId,
      actor: actorOf(claims),
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    };
    const response = await this.rpc.call<SalesPaymentVoidResponse>({
      queue: SALES_PAYMENTS_VOID_RPC,
      request: salesPaymentVoidMessageSchema,
      payload,
      response: salesPaymentVoidResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { payment: response.payment };
  }

  @Post('cash-sale')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('sales:pay', 'sales:write')
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: KEY_DESCRIPTION,
    schema: { type: 'string', example: 'cash-sale-2026-04-10-001' },
  })
  @ApiOperation({
    summary: 'The counter sale: invoice + full settlement, one key',
    description:
      'The invoice is CONFIRMING when the payment settles it; a rejection by ' +
      'inventory releases the allocation back to customer credit.',
  })
  async cashSale(
    @Body(new ZodValidationPipe(cashSaleBodySchema))
    body: z.infer<typeof cashSaleBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<{ invoice: unknown; payment: SalesPaymentSnapshot }> {
    const conversionRate = conversionRateOf(this.exchangeRates, this.config);
    const fxRate =
      body.fxRate ??
      defaultDocumentFxRate(this.exchangeRates, this.config, body.currency);
    const tenderFxRate =
      body.tenderFxRate ??
      defaultDocumentFxRate(
        this.exchangeRates,
        this.config,
        body.tenderCurrency,
      );
    const payload: CashSaleCreateMessage = {
      ...body,
      idempotencyKey: requiredKey(idempotencyKey),
      actor: actorOf(claims),
      permissions: claims?.permissions ?? [],
      ...(fxRate === undefined ? {} : { fxRate }),
      ...(tenderFxRate === undefined ? {} : { tenderFxRate }),
      ...(conversionRate === undefined ? {} : { conversionRate }),
    };
    const response = await this.rpc.call<CashSaleCreateResponse>({
      queue: SALES_CASH_SALES_CREATE_RPC,
      request: cashSaleCreateMessageSchema,
      payload,
      response: cashSaleCreateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { invoice: response.invoice, payment: response.payment };
  }
}

export { salesPaymentSnapshotSchema };
