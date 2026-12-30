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
  SALES_ORDERS_CANCEL_RPC,
  SALES_ORDERS_CONFIRM_RPC,
  SALES_ORDERS_CREATE_RPC,
  SALES_ORDERS_GET_RPC,
  SALES_ORDERS_LIST_RPC,
  SALES_ORDERS_REJECT_RPC,
  orderCancelMessageSchema,
  orderCancelResponseSchema,
  orderConfirmMessageSchema,
  orderConfirmResponseSchema,
  orderCreateMessageSchema,
  orderCreateResponseSchema,
  orderGetMessageSchema,
  orderGetResponseSchema,
  orderRejectMessageSchema,
  orderRejectResponseSchema,
  orderSnapshotSchema,
  orderSourceSchema,
  orderStatusSchema,
  ordersListMessageSchema,
  ordersListResponseSchema,
  type AccessTokenClaims,
  type OrderCancelMessage,
  type OrderCancelResponse,
  type OrderConfirmMessage,
  type OrderConfirmResponse,
  type OrderCreateMessage,
  type OrderCreateResponse,
  type OrderGetMessage,
  type OrderGetResponse,
  type OrderRejectMessage,
  type OrderRejectResponse,
  type OrderSnapshot,
  type OrdersListMessage,
  type OrdersListResponse,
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
import { optionalKey } from '../http/idempotency-key.js';
import { conversionRateOf, defaultDocumentFxRate } from './pricing-rates.js';

/**
 * The order routes (M4.11, 08-sales.md and flow 1 of 13-flows.md):
 * `/v1/orders`.
 *
 * This is the STAFF side, so the source is the gateway's to set: every order
 * written here is `STAFF` (a customer's own order arrives through
 * `/v1/me/orders` as `CUSTOMER_APP` and starts `REQUESTED`). A manual
 * `unitPrice` is `sales:override-price`, the same claim the service's pricing
 * assumes.
 */

const orderIdSchema = z.uuid();

export const ordersListQuerySchema = z
  .object({
    customerId: z.uuid().optional(),
    status: orderStatusSchema.optional(),
    source: orderSourceSchema.optional(),
    search: z.string().trim().min(1).max(120).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

// `idempotencyKey` travels in the header, never in the body: the message
// schema carries it so the RPC can hand it to the service, and the HTTP body
// is everything BUT it.
// `conversionRate` is internal: the gateway injects the official rate from
// finance's cache, never the client.
const createBodySchema = orderCreateMessageSchema.omit({
  actor: true,
  source: true,
  idempotencyKey: true,
  conversionRate: true,
});
// `customerId` is the gateway's own hard scope for `/v1/me/orders`: staff may
// not name it through the body, so it is masked out of this route too.
const cancelBodySchema = orderCancelMessageSchema.omit({
  actor: true,
  orderId: true,
  customerId: true,
  idempotencyKey: true,
});
const rejectBodySchema = orderRejectMessageSchema.omit({
  actor: true,
  orderId: true,
  idempotencyKey: true,
});

const KEY_DESCRIPTION =
  'Send one on every write: the same key replays the first answer instead of ' +
  'performing the transition twice (409 key_conflict for a different body).';

/** The documented `Idempotency-Key` header of an order write. */
const KEY_HEADER = {
  name: 'Idempotency-Key',
  required: false,
  description: KEY_DESCRIPTION,
  schema: { type: 'string', example: 'order-confirm-018f0000-c1' },
} as const;

const ORDER_EXAMPLE = {
  customerId: '018f0000-0000-7cc2-9d3e-0000000000c1',
  currency: 'SYP',
  deliveryMethod: 'PICKUP',
  lines: [
    { itemId: '018f0000-0000-7cc2-9d3e-0000000000a1', quantity: '12' },
  ],
};

@ApiTags('orders')
@ApiBearerAuth('authAccessToken')
@Controller('orders')
export class OrdersController {
  constructor(
    @Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort,
    @Inject(EXCHANGE_RATES) private readonly exchangeRates: ExchangeRateCache,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  @Get()
  @RequirePermissions('sales:read')
  @ApiOperation({ summary: 'List orders' })
  async list(
    @Query(new ZodValidationPipe(ordersListQuerySchema))
    query: z.infer<typeof ordersListQuerySchema>,
  ): Promise<Omit<OrdersListResponse, 'ok'>> {
    const payload: OrdersListMessage = query;
    return this.rpc.callWithoutOk<OrdersListResponse>({
      queue: SALES_ORDERS_LIST_RPC,
      request: ordersListMessageSchema,
      payload,
      response: ordersListResponseSchema,
    });
  }

  @Get(':orderId')
  @RequirePermissions('sales:read')
  @ApiOperation({ summary: 'One order with its lines' })
  async get(
    @Param('orderId', new ZodValidationPipe(orderIdSchema)) orderId: string,
  ): Promise<{ order: OrderSnapshot }> {
    const payload: OrderGetMessage = { orderId };
    const response = await this.rpc.call<OrderGetResponse>({
      queue: SALES_ORDERS_GET_RPC,
      request: orderGetMessageSchema,
      payload,
      response: orderGetResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { order: response.order };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('sales:write')
  @ApiOperation({
    summary: 'Create a staff order (DRAFT, priced from the customer list)',
    description:
      'A manual unitPrice on a line is sales:override-price; without it the ' +
      'customer’s list (or the default one) prices the line.',
  })
  @ApiBody({
    schema: zodBodySchema(createBodySchema),
    examples: { pickup: { summary: 'Twelve cartons, pickup', value: ORDER_EXAMPLE } },
  })
  @ApiHeader(KEY_HEADER)
  @ApiResponse({ status: 201, description: 'The DRAFT order' })
  @ApiResponse({ status: 422, description: 'Unknown item, no price or bad money' })
  async create(
    @Body(new ZodValidationPipe(createBodySchema))
    body: z.infer<typeof createBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<{ order: OrderSnapshot }> {
    // A line priced by hand is `sales:override-price`, not `sales:write`: the
    // list price is the promise, and writing over it is a separate decision.
    if (body.lines.some((line) => line.unitPrice !== undefined)) {
      assertClaim(claims, 'sales:override-price', 'a manual line price');
    }
    const key = optionalKey(idempotencyKey);
    const conversionRate = conversionRateOf(this.exchangeRates, this.config);
    const fxRate =
      body.fxRate ??
      defaultDocumentFxRate(this.exchangeRates, this.config, body.currency);
    const payload: OrderCreateMessage = {
      ...body,
      source: 'STAFF',
      actor: actorOf(claims),
      ...(fxRate === undefined ? {} : { fxRate }),
      ...(conversionRate === undefined ? {} : { conversionRate }),
      ...(key === undefined ? {} : { idempotencyKey: key }),
    };
    const response = await this.rpc.call<OrderCreateResponse>({
      queue: SALES_ORDERS_CREATE_RPC,
      request: orderCreateMessageSchema,
      payload,
      response: orderCreateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { order: response.order };
  }

  @Post(':orderId/confirm')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('sales:write')
  @ApiHeader(KEY_HEADER)
  @ApiOperation({
    summary: 'Confirm: CONFIRMED + PENDING reservation + sales.order.confirmed',
    description: 'Inventory answers later (M4.5); the order does not wait.',
  })
  async confirm(
    @Param('orderId', new ZodValidationPipe(orderIdSchema)) orderId: string,
    @CurrentUser() claims: AccessTokenClaims | undefined,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<{ order: OrderSnapshot }> {
    const key = optionalKey(idempotencyKey);
    const payload: OrderConfirmMessage = {
      orderId,
      actor: actorOf(claims),
      ...(key === undefined ? {} : { idempotencyKey: key }),
    };
    const response = await this.rpc.call<OrderConfirmResponse>({
      queue: SALES_ORDERS_CONFIRM_RPC,
      request: orderConfirmMessageSchema,
      payload,
      response: orderConfirmResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { order: response.order };
  }

  @Post(':orderId/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('sales:write')
  @ApiHeader(KEY_HEADER)
  @ApiOperation({ summary: 'Cancel and release the hold' })
  async cancel(
    @Param('orderId', new ZodValidationPipe(orderIdSchema)) orderId: string,
    @Body(new ZodValidationPipe(cancelBodySchema))
    body: z.infer<typeof cancelBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<{ order: OrderSnapshot }> {
    const key = optionalKey(idempotencyKey);
    const payload: OrderCancelMessage = {
      ...body,
      orderId,
      actor: actorOf(claims),
      ...(key === undefined ? {} : { idempotencyKey: key }),
    };
    const response = await this.rpc.call<OrderCancelResponse>({
      queue: SALES_ORDERS_CANCEL_RPC,
      request: orderCancelMessageSchema,
      payload,
      response: orderCancelResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { order: response.order };
  }

  @Post(':orderId/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('sales:write')
  @ApiHeader(KEY_HEADER)
  @ApiOperation({ summary: 'Reject a REQUESTED order with a reason' })
  async reject(
    @Param('orderId', new ZodValidationPipe(orderIdSchema)) orderId: string,
    @Body(new ZodValidationPipe(rejectBodySchema))
    body: z.infer<typeof rejectBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<{ order: OrderSnapshot }> {
    const key = optionalKey(idempotencyKey);
    const payload: OrderRejectMessage = {
      ...body,
      orderId,
      actor: actorOf(claims),
      ...(key === undefined ? {} : { idempotencyKey: key }),
    };
    const response = await this.rpc.call<OrderRejectResponse>({
      queue: SALES_ORDERS_REJECT_RPC,
      request: orderRejectMessageSchema,
      payload,
      response: orderRejectResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { order: response.order };
  }
}

export { orderSnapshotSchema };
