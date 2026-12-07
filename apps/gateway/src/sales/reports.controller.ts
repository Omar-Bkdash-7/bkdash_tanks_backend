import { Controller, Get, Inject, Query } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiResponse,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { z } from 'zod';
import {
  SALES_CUSTOMERS_AGING_RPC,
  agingBucketSchema,
  salesAgingMessageSchema,
  salesAgingResponseSchema,
  salesOpenInvoiceRowSchema,
  type SalesAgingMessage,
  type SalesAgingResponse,
} from '@bkdash/contracts';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';
import { zodBodySchema } from '../http/api-schema.js';

/**
 * The receivables report the finance screen could not ask for (P0.6).
 *
 * This is a READ of sales' own aging computation (`sales.customers.aging`):
 * the service owns which invoices are still open and how late they are, the
 * gateway only publishes it. Recomputing the buckets here would give the
 * screen a second definition of \"overdue\" to drift from.
 */

const agingResponseSchema = z
  .object({
    asOf: z.string(),
    rows: z.array(salesOpenInvoiceRowSchema),
    totals: z.array(
      z.object({ currency: z.string().length(3), outstanding: z.string() }).strict(),
    ),
    buckets: z.array(
      z.object({ bucket: agingBucketSchema, outstanding: z.string() }).strict(),
    ),
  })
  .strict();

@ApiTags('reports')
@ApiBearerAuth('authAccessToken')
@Controller('reports')
export class SalesReportsController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Get('receivables-aging')
  @RequirePermissions('reports:read')
  @ApiOperation({
    summary: 'Open receivables by aging bucket, as of a business date',
    description:
      'Every invoice that still owes something, with its days overdue and ' +
      'the bucket it falls in, plus the totals per currency and per bucket. ' +
      '`asOf` defaults to today and is echoed in the answer: the same call ' +
      'tomorrow can bucket the same invoice differently, so the report always ' +
      'says which day it is about. `currency` narrows the report to one ' +
      'currency; `customerId` to one customer. Rows are never paginated away: ' +
      'aging is a total, and a page would make the totals lie.',
  })
  // P0.1: a parameter without `schema` publishes `schema: {}`, which a client
  // generator cannot type. A query string always carries strings.
  @ApiQuery({ name: 'asOf', required: false, schema: { type: 'string', format: 'date' }, description: 'Business date (YYYY-MM-DD); defaults to today.' })
  @ApiQuery({ name: 'currency', required: false, schema: { type: 'string' }, description: 'Only this currency.' })
  @ApiQuery({ name: 'customerId', required: false, schema: { type: 'string', format: 'uuid' }, description: 'Only this customer.' })
  /**
   * The documented 422 stays in the contract because removing a published
   * status is a breaking change the drift gate refuses, but neither reason can
   * happen today: sales' aging filters and aggregates and never looks the
   * customer up (an unknown one is an empty report, not a 404), while the
   * response schema is the success shape only, so a refusal would have been a
   * 502 rather than the 422 this line promises. Making the promise true is a
   * product decision — refuse an unknown customer/currency, or drop the entry
   * in a new contract version — and is recorded in
   * `docs/tasks/verification/p0.6-read-models-verification.md` (2026-12-05).
   */
  @ApiOkResponse({ schema: zodBodySchema(agingResponseSchema) })
  @ApiResponse({ status: 422, description: 'invalid_currency | customer_not_found' })
  async receivablesAging(
    @Query(new ZodValidationPipe(salesAgingMessageSchema))
    query: z.infer<typeof salesAgingMessageSchema>,
  ): Promise<Omit<SalesAgingResponse, 'ok'>> {
    const payload: SalesAgingMessage = query;
    return this.rpc.callWithoutOk<SalesAgingResponse>({
      queue: SALES_CUSTOMERS_AGING_RPC,
      request: salesAgingMessageSchema,
      payload,
      response: salesAgingResponseSchema,
    });
  }
}
