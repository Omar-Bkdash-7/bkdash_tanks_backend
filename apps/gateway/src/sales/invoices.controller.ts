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
  SALES_INVOICES_CANCEL_RPC,
  SALES_INVOICES_CONFIRM_RPC,
  SALES_INVOICES_CREATE_RPC,
  SALES_INVOICES_GET_RPC,
  SALES_INVOICES_LIST_RPC,
  invoiceConfirmMessageSchema,
  invoiceConfirmResponseSchema,
  invoiceCreateMessageSchema,
  invoiceCreateResponseSchema,
  invoiceDeliveryStatusSchema,
  invoiceGetMessageSchema,
  invoiceGetResponseSchema,
  invoicePaymentStatusSchema,
  invoiceSnapshotSchema,
  invoiceStatusSchema,
  invoicesListMessageSchema,
  invoicesListResponseSchema,
  salesInvoiceCancelMessageSchema,
  salesInvoiceCancelResponseSchema,
  type AccessTokenClaims,
  type InvoiceConfirmMessage,
  type InvoiceConfirmResponse,
  type InvoiceCreateMessage,
  type InvoiceCreateResponse,
  type InvoiceGetMessage,
  type InvoiceGetResponse,
  type InvoiceSnapshot,
  type InvoicesListMessage,
  type InvoicesListResponse,
  type SalesInvoiceCancelMessage,
  type SalesInvoiceCancelResponse,
} from '@bkdash/contracts';
import { CONFIG, type AppConfig } from '@bkdash/common';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC, EXCHANGE_RATES } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import type { ExchangeRateCache } from '../finance/exchange-rates.js';
import { assertClaim } from '../auth/claim-checks.js';
import { actorOf } from '../identity/identity.request-context.js';
import { throwRefusal } from '../http/refusals.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';
import { zodBodySchema } from '../http/api-schema.js';
import { requiredKey } from '../http/idempotency-key.js';
import { conversionRateOf, defaultDocumentFxRate } from './pricing-rates.js';

/**
 * The invoice routes (M4.11, 08-sales.md rules 1 and 2, flow 1 of
 * 13-flows.md): `/v1/invoices`.
 *
 * COST VISIBILITY: the reads forward the token's permission claims in the
 * message's `permissions` field and sales shapes the answer, so `cogsBase` and
 * every line's `unitCostBase` are `null` without `costs:read` — one rule, in
 * the service that owns the numbers (ADR-025).
 *
 * Confirming and cancelling carry an `Idempotency-Key`: both are state
 * transitions, and a retried request must be able to prove it is the same one.
 * `overrideCredit` is the gateway's `sales:override-credit` decision, passed to
 * the service that measures the exposure.
 */

const invoiceIdSchema = z.uuid();

const KEY_DESCRIPTION =
  'Same key + same body returns the first answer (409 key_conflict on a different body).';

export const invoicesListQuerySchema = z
  .object({
    customerId: z.uuid().optional(),
    orderId: z.uuid().optional(),
    status: invoiceStatusSchema.optional(),
    paymentStatus: invoicePaymentStatusSchema.optional(),
    deliveryStatus: invoiceDeliveryStatusSchema.optional(),
    search: z.string().trim().min(1).max(120).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

// `conversionRate` is internal: the gateway injects the official rate from
// finance's cache, never the client.
const createBodySchema = invoiceCreateMessageSchema.omit({
  actor: true,
  conversionRate: true,
});
const confirmBodySchema = z
  .object({
    overrideCredit: z.boolean().optional(),
    expectedVersion: z.number().int().min(1).optional(),
  })
  .strict();
const cancelBodySchema = z
  .object({
    reason: z.string().trim().max(4_000).optional(),
    expectedVersion: z.number().int().min(1).optional(),
  })
  .strict();

const INVOICE_EXAMPLE = {
  customerId: '018f0000-0000-7cc2-9d3e-0000000000c1',
  currency: 'SYP',
  deliveryMethod: 'PICKUP',
  lines: [{ itemId: '018f0000-0000-7cc2-9d3e-0000000000a1', quantity: '6' }],
};

@ApiTags('invoices')
@ApiBearerAuth('authAccessToken')
@Controller('invoices')
export class InvoicesController {
  constructor(
    @Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort,
    @Inject(EXCHANGE_RATES) private readonly exchangeRates: ExchangeRateCache,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  @Get()
  @RequirePermissions('sales:read')
  @ApiOperation({
    summary: 'List invoices',
    description: 'Cost fields are null without costs:read.',
  })
  async list(
    @Query(new ZodValidationPipe(invoicesListQuerySchema))
    query: z.infer<typeof invoicesListQuerySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<Omit<InvoicesListResponse, 'ok'>> {
    const payload: InvoicesListMessage = {
      ...query,
      permissions: claims?.permissions ?? [],
    };
    return this.rpc.callWithoutOk<InvoicesListResponse>({
      queue: SALES_INVOICES_LIST_RPC,
      request: invoicesListMessageSchema,
      payload,
      response: invoicesListResponseSchema,
    });
  }

  @Get(':invoiceId')
  @RequirePermissions('sales:read')
  @ApiOperation({
    summary: 'One invoice with its lines',
    description: 'cogsBase and unitCostBase are null without costs:read.',
  })
  async get(
    @Param('invoiceId', new ZodValidationPipe(invoiceIdSchema))
    invoiceId: string,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ invoice: InvoiceSnapshot }> {
    const payload: InvoiceGetMessage = {
      invoiceId,
      permissions: claims?.permissions ?? [],
    };
    const response = await this.rpc.call<InvoiceGetResponse>({
      queue: SALES_INVOICES_GET_RPC,
      request: invoiceGetMessageSchema,
      payload,
      response: invoiceGetResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { invoice: response.invoice };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('sales:write')
  @ApiOperation({
    summary: 'Create a DRAFT invoice, direct or from an order',
    description:
      'Direct = customerId + lines (priced like an order line); from an order ' +
      '= orderId, whose remaining lines are copied.',
  })
  @ApiBody({
    schema: zodBodySchema(createBodySchema),
    examples: { direct: { summary: 'Six cartons, pickup', value: INVOICE_EXAMPLE } },
  })
  @ApiResponse({ status: 201, description: 'The DRAFT invoice' })
  @ApiResponse({ status: 422, description: 'Unknown item, no price or bad money' })
  async create(
    @Body(new ZodValidationPipe(createBodySchema))
    body: z.infer<typeof createBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ invoice: InvoiceSnapshot }> {
    // A hand-written price is `sales:override-price` (see the order route).
    if (body.lines?.some((line) => line.unitPrice !== undefined) === true) {
      assertClaim(claims, 'sales:override-price', 'a manual line price');
    }
    const conversionRate = conversionRateOf(this.exchangeRates, this.config);
    // A direct non-base invoice without an explicit rate defaults to the
    // cached official one. An order invoice copies the order's own rate, so
    // its body must not carry a different rate: only default for direct ones.
    const fxRate =
      body.fxRate ??
      (body.orderId === undefined && body.currency !== undefined
        ? defaultDocumentFxRate(this.exchangeRates, this.config, body.currency)
        : undefined);
    const payload: InvoiceCreateMessage = {
      ...body,
      actor: actorOf(claims),
      permissions: claims?.permissions ?? [],
      ...(fxRate === undefined ? {} : { fxRate }),
      ...(conversionRate === undefined ? {} : { conversionRate }),
    };
    const response = await this.rpc.call<InvoiceCreateResponse>({
      queue: SALES_INVOICES_CREATE_RPC,
      request: invoiceCreateMessageSchema,
      payload,
      response: invoiceCreateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { invoice: response.invoice };
  }

  @ApiBody({ schema: zodBodySchema(confirmBodySchema) })
  @Post(':invoiceId/confirm')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('sales:write')
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: KEY_DESCRIPTION,
    schema: { type: 'string', example: 'invoice-2026-04-01-0007' },
  })
  @ApiOperation({
    summary: 'Confirm: CONFIRMING, the ledger debt and the inventory submission',
    description:
      '409 credit_limit_exceeded carries the exposure; inventory answers ' +
      'later and the saga finalises. Needs sales:override-credit to override.',
  })
  @ApiResponse({ status: 200, description: 'The CONFIRMING invoice' })
  @ApiResponse({ status: 409, description: 'Credit limit, state or key clash' })
  async confirm(
    @Param('invoiceId', new ZodValidationPipe(invoiceIdSchema))
    invoiceId: string,
    @Body(new ZodValidationPipe(confirmBodySchema))
    body: z.infer<typeof confirmBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<{ invoice: InvoiceSnapshot }> {
    // Overruling the credit limit is its own claim, not a flag the write
    // permission may set on its own.
    if (body.overrideCredit === true) {
      assertClaim(claims, 'sales:override-credit', 'overriding the credit limit');
    }
    const payload: InvoiceConfirmMessage = {
      ...body,
      invoiceId,
      idempotencyKey: requiredKey(idempotencyKey),
      actor: actorOf(claims),
      permissions: claims?.permissions ?? [],
    };
    const response = await this.rpc.call<InvoiceConfirmResponse>({
      queue: SALES_INVOICES_CONFIRM_RPC,
      request: invoiceConfirmMessageSchema,
      payload,
      response: invoiceConfirmResponseSchema,
    });
    if (!response.ok) {
      if (response.reason === 'credit_limit_exceeded') {
        throwRefusal(response.reason, 'credit limit exceeded');
      }
      throwRefusal(response.reason);
    }
    return { invoice: response.invoice };
  }

  @ApiBody({ schema: zodBodySchema(cancelBodySchema) })
  @Post(':invoiceId/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('sales:write')
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: KEY_DESCRIPTION,
    schema: { type: 'string', example: 'cancel-2026-04-02-0003' },
  })
  @ApiOperation({
    summary: 'Cancel with an INVOICE_CANCEL reversal and a restock event',
    description: '409 payments_allocated / returns_exist while another document claims it.',
  })
  async cancel(
    @Param('invoiceId', new ZodValidationPipe(invoiceIdSchema))
    invoiceId: string,
    @Body(new ZodValidationPipe(cancelBodySchema))
    body: z.infer<typeof cancelBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<{ invoice: InvoiceSnapshot }> {
    const payload: SalesInvoiceCancelMessage = {
      ...body,
      invoiceId,
      idempotencyKey: requiredKey(idempotencyKey),
      actor: actorOf(claims),
      permissions: claims?.permissions ?? [],
    };
    const response = await this.rpc.call<SalesInvoiceCancelResponse>({
      queue: SALES_INVOICES_CANCEL_RPC,
      request: salesInvoiceCancelMessageSchema,
      payload,
      response: salesInvoiceCancelResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { invoice: response.invoice };
  }
}

export { invoiceSnapshotSchema };
