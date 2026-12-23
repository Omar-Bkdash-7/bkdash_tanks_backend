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
  PROCUREMENT_PAYMENTS_CREATE_RPC,
  PROCUREMENT_PAYMENTS_GET_RPC,
  PROCUREMENT_PAYMENTS_LIST_RPC,
  PROCUREMENT_PAYMENTS_VOID_RPC,
  businessDateSchema,
  paymentDocStatusSchema,
  paymentMethodSchema,
  supplierPaymentAllocationInputSchema,
  supplierPaymentCreateMessageSchema,
  supplierPaymentCreateResponseSchema,
  supplierPaymentGetMessageSchema,
  supplierPaymentGetResponseSchema,
  supplierPaymentSnapshotSchema,
  supplierPaymentVoidMessageSchema,
  supplierPaymentVoidResponseSchema,
  supplierPaymentsListMessageSchema,
  supplierPaymentsListResponseSchema,
  type AccessTokenClaims,
  type SupplierPaymentCreateMessage,
  type SupplierPaymentCreateResponse,
  type SupplierPaymentGetMessage,
  type SupplierPaymentGetResponse,
  type SupplierPaymentSnapshot,
  type SupplierPaymentVoidMessage,
  type SupplierPaymentVoidResponse,
  type SupplierPaymentsListMessage,
  type SupplierPaymentsListResponse,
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
 * The supplier-payment routes (M2.11, 06-procurement.md, flow 4 of
 * 13-flows.md): `/v1/supplier-payments`.
 *
 * Money moving out needs `procurement:pay`. The `Idempotency-Key` header
 * rides the message's `idempotencyKey`: a repeated request returns the first
 * answer instead of paying twice (ADR-029 §6).
 */

const paymentId = z.uuid();

export const listQuerySchema = z
  .object({
    supplierId: z.uuid().optional(),
    status: paymentDocStatusSchema.optional(),
    from: businessDateSchema.optional(),
    to: businessDateSchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

export const createBodySchema = z
  .object({
    supplierId: z.uuid(),
    paymentDate: businessDateSchema,
    tenderCurrency: z.string().trim().regex(/^[A-Z]{3}$/),
    tenderAmount: z.string().regex(/^\d{1,15}(\.\d{1,2})?$/),
    fxRate: z.string().regex(/^\d{1,10}(\.\d{1,6})?$/).optional(),
    settleCurrency: z.string().trim().regex(/^[A-Z]{3}$/),
    settleAmount: z.string().regex(/^\d{1,15}(\.\d{1,2})?$/).optional(),
    method: paymentMethodSchema,
    accountId: z.uuid().optional(),
    reference: z.string().trim().max(80).optional(),
    note: z.string().trim().max(4_000).optional(),
    allocations: z.array(supplierPaymentAllocationInputSchema).min(1).max(200).optional(),
  })
  .strict();

const voidBodySchema = supplierPaymentVoidMessageSchema.omit({
  actor: true,
  paymentId: true,
});

const PAYMENT_EXAMPLE = {
  supplierId: '018f0000-0000-7cc2-9d3e-0000000000b1',
  paymentDate: '2026-04-10',
  tenderCurrency: 'SYP',
  tenderAmount: '7500000',
  fxRate: '1',
  settleCurrency: 'USD',
  settleAmount: '500',
  method: 'BANK_TRANSFER',
  reference: 'TRF-8812',
};

@ApiTags('supplier-payments')
@ApiBearerAuth('authAccessToken')
@Controller('supplier-payments')
export class SupplierPaymentsController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Get()
  @RequirePermissions('procurement:read')
  @ApiOperation({ summary: 'List supplier payments' })
  async list(
    @Query(new ZodValidationPipe(listQuerySchema))
    query: z.infer<typeof listQuerySchema>,
  ): Promise<Omit<SupplierPaymentsListResponse, 'ok'>> {
    const payload: SupplierPaymentsListMessage = query;
    return this.rpc.callWithoutOk<SupplierPaymentsListResponse>({
      queue: PROCUREMENT_PAYMENTS_LIST_RPC,
      request: supplierPaymentsListMessageSchema,
      payload,
      response: supplierPaymentsListResponseSchema,
    });
  }

  @Get(':paymentId')
  @RequirePermissions('procurement:read')
  @ApiOperation({ summary: 'One payment with its allocations' })
  async get(
    @Param('paymentId', new ZodValidationPipe(paymentId)) paymentId: string,
  ): Promise<{ payment: SupplierPaymentSnapshot }> {
    const payload: SupplierPaymentGetMessage = { paymentId };
    const response = await this.rpc.call<SupplierPaymentGetResponse>({
      queue: PROCUREMENT_PAYMENTS_GET_RPC,
      request: supplierPaymentGetMessageSchema,
      payload,
      response: supplierPaymentGetResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { payment: response.payment };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('procurement:pay')
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description: 'Same key + same body returns the first payment (409 on a different body).',
    schema: { type: 'string', example: 'pay-2026-04-10-001' },
  })
  @ApiOperation({
    summary: 'Record a payment and allocate it',
    description:
      'Tender = what was handed over, settle = the debt it clears. Without ' +
      'allocations the oldest due invoices are paid first; a surplus stays a ' +
      'credit with the supplier.',
  })
  @ApiBody({
    schema: zodBodySchema(createBodySchema),
    examples: {
      twoCurrencies: {
        summary: '7,500,000 SYP settles 500 USD',
        value: PAYMENT_EXAMPLE,
      },
    },
  })
  @ApiResponse({ status: 201, description: 'The payment and its allocations' })
  @ApiResponse({ status: 422, description: 'Invalid money or allocation' })
  async create(
    @Body(new ZodValidationPipe(createBodySchema))
    body: z.infer<typeof createBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<{ payment: SupplierPaymentSnapshot }> {
    const payload: SupplierPaymentCreateMessage = {
      ...body,
      actor: actorOf(claims),
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    };
    const response = await this.rpc.call<SupplierPaymentCreateResponse>({
      queue: PROCUREMENT_PAYMENTS_CREATE_RPC,
      request: supplierPaymentCreateMessageSchema,
      payload,
      response: supplierPaymentCreateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { payment: response.payment };
  }

  @Post(':paymentId/void')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('procurement:pay')
  @ApiOperation({
    summary: 'Void with a reversing entry and free the invoices',
  })
  async void(
    @Param('paymentId', new ZodValidationPipe(paymentId)) paymentId: string,
    @Body(new ZodValidationPipe(voidBodySchema))
    body: z.infer<typeof voidBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ payment: SupplierPaymentSnapshot }> {
    const payload: SupplierPaymentVoidMessage = {
      ...body,
      paymentId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<SupplierPaymentVoidResponse>({
      queue: PROCUREMENT_PAYMENTS_VOID_RPC,
      request: supplierPaymentVoidMessageSchema,
      payload,
      response: supplierPaymentVoidResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { payment: response.payment };
  }
}

export { supplierPaymentSnapshotSchema };
