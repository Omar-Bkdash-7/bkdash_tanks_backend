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
  PROCUREMENT_INVOICES_CANCEL_RPC,
  PROCUREMENT_INVOICES_CONFIRM_RPC,
  PROCUREMENT_INVOICES_CREATE_RPC,
  PROCUREMENT_INVOICES_GET_RPC,
  PROCUREMENT_INVOICES_LIST_RPC,
  PROCUREMENT_INVOICES_RETRY_RPC,
  PROCUREMENT_INVOICES_UPDATE_RPC,
  businessDateSchema,
  syncStatusSchema,
  paymentStatusSchema,
  purchaseInvoiceCancelMessageSchema,
  purchaseInvoiceCancelResponseSchema,
  purchaseInvoiceConfirmMessageSchema,
  purchaseInvoiceConfirmResponseSchema,
  purchaseInvoiceCreateMessageSchema,
  purchaseInvoiceCreateResponseSchema,
  purchaseInvoiceGetMessageSchema,
  purchaseInvoiceGetResponseSchema,
  purchaseInvoiceLineInputSchema,
  purchaseInvoiceRetryMessageSchema,
  purchaseInvoiceRetryResponseSchema,
  purchaseInvoiceSnapshotSchema,
  purchaseInvoiceUpdateMessageSchema,
  purchaseInvoiceUpdateResponseSchema,
  purchaseInvoicesListMessageSchema,
  purchaseInvoicesListResponseSchema,
  purchaseStatusSchema,
  type AccessTokenClaims,
  type PurchaseInvoiceCancelMessage,
  type PurchaseInvoiceCancelResponse,
  type PurchaseInvoiceConfirmMessage,
  type PurchaseInvoiceConfirmResponse,
  type PurchaseInvoiceCreateMessage,
  type PurchaseInvoiceCreateResponse,
  type PurchaseInvoiceGetMessage,
  type PurchaseInvoiceGetResponse,
  type PurchaseInvoiceRetryMessage,
  type PurchaseInvoiceRetryResponse,
  type PurchaseInvoiceSnapshot,
  type PurchaseInvoiceUpdateMessage,
  type PurchaseInvoiceUpdateResponse,
  type PurchaseInvoicesListMessage,
  type PurchaseInvoicesListResponse,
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
 * The purchase-invoice routes (M2.11, 06-procurement.md, flow 2 of
 * 13-flows.md): `/v1/purchase-invoices`.
 *
 * Confirming does not wait for inventory: the service flips the document to
 * CONFIRMED/PENDING and publishes, and M2.8 settles `inventoryStatus`
 * afterwards. `POST /:id/retry` republishes a FAILED sync (or a refused
 * cancellation reversal).
 */

const invoiceId = z.uuid();

export const listQuerySchema = z
  .object({
    supplierId: z.uuid().optional(),
    status: purchaseStatusSchema.optional(),
    inventoryStatus: syncStatusSchema.optional(),
    paymentStatus: paymentStatusSchema.optional(),
    from: businessDateSchema.optional(),
    to: businessDateSchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

export const createBodySchema = z
  .object({
    supplierId: z.uuid(),
    supplierInvoiceNo: z.string().trim().min(1).max(60).optional(),
    invoiceDate: businessDateSchema,
    dueDate: businessDateSchema.optional(),
    currency: z
      .string()
      .trim()
      .regex(/^[A-Z]{3}$/),
    fxRate: z.string().regex(/^\d{1,10}(\.\d{1,6})?$/),
    taxAmount: z
      .string()
      .regex(/^\d{1,15}(\.\d{1,2})?$/)
      .optional(),
    note: z.string().trim().max(4_000).optional(),
    lines: z.array(purchaseInvoiceLineInputSchema).min(1).max(500),
  })
  .strict();

export const updateBodySchema = z
  .object({
    expectedVersion: z.number().int().min(1).optional(),
    supplierInvoiceNo: z.string().trim().min(1).max(60).nullable().optional(),
    invoiceDate: businessDateSchema.optional(),
    dueDate: businessDateSchema.nullable().optional(),
    currency: z
      .string()
      .trim()
      .regex(/^[A-Z]{3}$/)
      .optional(),
    fxRate: z
      .string()
      .regex(/^\d{1,10}(\.\d{1,6})?$/)
      .optional(),
    taxAmount: z
      .string()
      .regex(/^\d{1,15}(\.\d{1,2})?$/)
      .optional(),
    note: z.string().trim().max(4_000).nullable().optional(),
    lines: z.array(purchaseInvoiceLineInputSchema).min(1).max(500).optional(),
  })
  .strict();

const confirmBodySchema = purchaseInvoiceConfirmMessageSchema.omit({
  actor: true,
  invoiceId: true,
});
const cancelBodySchema = purchaseInvoiceCancelMessageSchema.omit({
  actor: true,
  invoiceId: true,
});

const INVOICE_EXAMPLE = {
  supplierId: '018f0000-0000-7cc2-9d3e-0000000000b1',
  supplierInvoiceNo: 'INV-2291',
  invoiceDate: '2026-04-01',
  dueDate: '2026-05-01',
  currency: 'USD',
  fxRate: '1500',
  lines: [
    {
      itemId: '018f0000-0000-7cc2-9d3e-0000000000a1',
      quantity: '10',
      unitPrice: '100',
    },
  ],
};

@ApiTags('purchase-invoices')
@ApiBearerAuth('authAccessToken')
@Controller('purchase-invoices')
export class PurchaseInvoicesController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Get()
  @RequirePermissions('procurement:read')
  @ApiOperation({ summary: 'List purchase invoices' })
  async list(
    @Query(new ZodValidationPipe(listQuerySchema))
    query: z.infer<typeof listQuerySchema>,
  ): Promise<Omit<PurchaseInvoicesListResponse, 'ok'>> {
    const payload: PurchaseInvoicesListMessage = query;
    return this.rpc.callWithoutOk<PurchaseInvoicesListResponse>({
      queue: PROCUREMENT_INVOICES_LIST_RPC,
      request: purchaseInvoicesListMessageSchema,
      payload,
      response: purchaseInvoicesListResponseSchema,
    });
  }

  @Get(':invoiceId')
  @RequirePermissions('procurement:read')
  @ApiOperation({ summary: 'One purchase invoice with its lines' })
  async get(
    @Param('invoiceId', new ZodValidationPipe(invoiceId)) invoiceId: string,
  ): Promise<{ invoice: PurchaseInvoiceSnapshot }> {
    const payload: PurchaseInvoiceGetMessage = { invoiceId };
    const response = await this.rpc.call<PurchaseInvoiceGetResponse>({
      queue: PROCUREMENT_INVOICES_GET_RPC,
      request: purchaseInvoiceGetMessageSchema,
      payload,
      response: purchaseInvoiceGetResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { invoice: response.invoice };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('procurement:write')
  @ApiOperation({
    summary: 'Create a DRAFT invoice',
    description:
      'Line snapshots come from inventory.items.resolve; money is computed ' +
      'with libs/money (lineTotal, total, totalBase, unitCostBase).',
  })
  @ApiBody({
    schema: zodBodySchema(createBodySchema),
    examples: { invoice: { summary: 'Ten units at 100 USD', value: INVOICE_EXAMPLE } },
  })
  @ApiResponse({ status: 201, description: 'The draft' })
  @ApiResponse({ status: 422, description: 'Unknown item or invalid money' })
  async create(
    @Body(new ZodValidationPipe(createBodySchema))
    body: z.infer<typeof createBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ invoice: PurchaseInvoiceSnapshot }> {
    const payload: PurchaseInvoiceCreateMessage = {
      ...body,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<PurchaseInvoiceCreateResponse>({
      queue: PROCUREMENT_INVOICES_CREATE_RPC,
      request: purchaseInvoiceCreateMessageSchema,
      payload,
      response: purchaseInvoiceCreateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { invoice: response.invoice };
  }

  @ApiBody({ schema: zodBodySchema(updateBodySchema) })
  @Patch(':invoiceId')
  @RequirePermissions('procurement:write')
  @ApiOperation({ summary: 'Edit a DRAFT (versioned)' })
  async update(
    @Param('invoiceId', new ZodValidationPipe(invoiceId)) invoiceId: string,
    @Body(new ZodValidationPipe(updateBodySchema))
    body: z.infer<typeof updateBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ invoice: PurchaseInvoiceSnapshot }> {
    const payload: PurchaseInvoiceUpdateMessage = {
      ...body,
      invoiceId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<PurchaseInvoiceUpdateResponse>({
      queue: PROCUREMENT_INVOICES_UPDATE_RPC,
      request: purchaseInvoiceUpdateMessageSchema,
      payload,
      response: purchaseInvoiceUpdateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { invoice: response.invoice };
  }

  @Post(':invoiceId/confirm')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('procurement:write')
  @ApiOperation({
    summary: 'Confirm: CONFIRMED + PENDING + INVOICE ledger entry + event',
    description: 'One transaction; inventory answers later (M2.8).',
  })
  async confirm(
    @Param('invoiceId', new ZodValidationPipe(invoiceId)) invoiceId: string,
    @Body(new ZodValidationPipe(confirmBodySchema))
    body: z.infer<typeof confirmBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ invoice: PurchaseInvoiceSnapshot }> {
    const payload: PurchaseInvoiceConfirmMessage = {
      ...body,
      invoiceId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<PurchaseInvoiceConfirmResponse>({
      queue: PROCUREMENT_INVOICES_CONFIRM_RPC,
      request: purchaseInvoiceConfirmMessageSchema,
      payload,
      response: purchaseInvoiceConfirmResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { invoice: response.invoice };
  }

  @Post(':invoiceId/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('procurement:write')
  @ApiOperation({
    summary: 'Cancel with a reversing ledger entry',
    description: '409 payments_allocated while an active payment covers it.',
  })
  async cancel(
    @Param('invoiceId', new ZodValidationPipe(invoiceId)) invoiceId: string,
    @Body(new ZodValidationPipe(cancelBodySchema))
    body: z.infer<typeof cancelBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ invoice: PurchaseInvoiceSnapshot }> {
    const payload: PurchaseInvoiceCancelMessage = {
      ...body,
      invoiceId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<PurchaseInvoiceCancelResponse>({
      queue: PROCUREMENT_INVOICES_CANCEL_RPC,
      request: purchaseInvoiceCancelMessageSchema,
      payload,
      response: purchaseInvoiceCancelResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { invoice: response.invoice };
  }

  @Post(':invoiceId/retry')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('procurement:write')
  @ApiOperation({
    summary: 'Republish a FAILED sync (409 when nothing failed)',
  })
  async retry(
    @Param('invoiceId', new ZodValidationPipe(invoiceId)) invoiceId: string,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ invoice: PurchaseInvoiceSnapshot }> {
    const payload: PurchaseInvoiceRetryMessage = {
      invoiceId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<PurchaseInvoiceRetryResponse>({
      queue: PROCUREMENT_INVOICES_RETRY_RPC,
      request: purchaseInvoiceRetryMessageSchema,
      payload,
      response: purchaseInvoiceRetryResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { invoice: response.invoice };
  }
}

export { purchaseInvoiceSnapshotSchema };
