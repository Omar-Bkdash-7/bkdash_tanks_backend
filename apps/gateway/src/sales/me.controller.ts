import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiHeader,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { z } from 'zod';
import {
  INVENTORY_AVAILABILITY_CHECK_RPC,
  INVENTORY_CATEGORIES_LIST_RPC,
  INVENTORY_ITEMS_IMAGES_RPC,
  INVENTORY_ITEMS_LIST_RPC,
  SALES_CATALOG_ITEMS_RPC,
  SALES_CUSTOMERS_DELETION_CHECK_RPC,
  SALES_CUSTOMERS_ME_RPC,
  SALES_CUSTOMERS_STATEMENT_RPC,
  SALES_ORDERS_CANCEL_RPC,
  SALES_ORDERS_CREATE_RPC,
  SALES_ORDERS_GET_RPC,
  SALES_ORDERS_LIST_RPC,
  availabilityCheckMessageSchema,
  availabilityCheckResponseSchema,
  categoriesListMessageSchema,
  categoriesListResponseSchema,
  itemImagesMessageSchema,
  itemsListMessageSchema,
  itemsListResponseSchema,
  itemImagesResponseSchema,
  catalogItemsMessageSchema,
  catalogItemsResponseSchema,
  customerDeletionCheckMessageSchema,
  customerDeletionCheckResponseSchema,
  customerMeMessageSchema,
  customerMeResponseSchema,
  orderCancelMessageSchema,
  orderCancelResponseSchema,
  orderCreateMessageSchema,
  orderCreateResponseSchema,
  orderGetMessageSchema,
  orderGetResponseSchema,
  orderStatusSchema,
  ordersListMessageSchema,
  ordersListResponseSchema,
  salesStatementFormatSchema,
  salesStatementMessageSchema,
  salesStatementResponseSchema,
  type AccessTokenClaims,
  type AvailabilityCheckResponse,
  type CatalogItem,
  type CategoriesListResponse,
  type CatalogItemsResponse,
  type CatalogItemsMessage,
  type ItemImagesResponse,
  type ItemsListResponse,
  type CustomerMeMessage,
  type CustomerMeResponse,
  type CustomerDeletionCheckMessage,
  type CustomerDeletionCheckResponse,
  type CustomerSnapshot,
  type OrderCancelMessage,
  type OrderCancelResponse,
  type OrderCreateMessage,
  type OrderCreateResponse,
  type OrderGetMessage,
  type OrderGetResponse,
  type OrderSnapshot,
  type OrdersListMessage,
  type OrdersListResponse,
  type SalesStatementMessage,
  type SalesStatementResponse,
} from '@bkdash/contracts';
import type { Request } from 'express';
import { CONFIG, type AppConfig } from '@bkdash/common';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { assertClaim } from '../auth/claim-checks.js';
import { AUTH_RPC, DOMAIN_RPC, EXCHANGE_RATES } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import type { ExchangeRateCache } from '../finance/exchange-rates.js';
import type { AuthRpcPort } from '../identity/auth-rpc.port.js';
import { actorOf, requestContext } from '../identity/identity.request-context.js';
import { throwRefusal } from '../http/refusals.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';
import { zodBodySchema } from '../http/api-schema.js';
import { optionalKey, requiredKey } from '../http/idempotency-key.js';
import { statementQuerySchema } from './customers.controller.js';
import {
  catalogResponseSchema,
  createOrderBodySchema,
  customerCancelBodySchema,
  meCatalogQuerySchema,
  meOrdersQuerySchema,
  meProfileResponseSchema,
  orderIdSchema,
} from './me.schemas.js';
import {
  assertOrderable,
  forbiddenOrderFields,
  provisioningOf,
  requireCustomer,
  type Provisioning,
} from './me.rules.js';
import { conversionRateOf, defaultDocumentFxRate } from './pricing-rates.js';

/**
 * The customer app (M4.11): `/v1/me/*`.
 *
 * Every route starts by asking sales who the token belongs to
 * (`sales.customers.me` with the token's `sub`). That is the whole isolation
 * design: the routes take no customer id, no document id belonging to anybody
 * else, and no query that could name another account — the scope is resolved
 * once, from the session, and everything below it uses that one id. A foreign
 * order asked for by id is `not_found`, never `forbidden` (the service's hard
 * scope, and the difference leaks nothing about who owns it).
 *
 * `/catalog` is the one place the gateway joins two services (ADR-057): prices
 * come from sales (the customer's price list) and availability from inventory
 * (the balance). Neither may copy the other's numbers, so the join happens at
 * the edge, in the answer only.
 *
 * No permission is required beyond being signed in: a customer account holds
 * `sales:*` for nothing, and the scope — not a claim — is what keeps its
 * documents its own.
 */

interface MeProfile {
  user: {
    userId: string;
    role: AccessTokenClaims['role'];
    permissions: string[];
  };
  customer: CustomerSnapshot | null;
  provisioning: Provisioning;
}

const KEY_DESCRIPTION =
  'Same key + same body replays the first answer; a different body with the same key is 409 key_conflict.';

const ORDER_EXAMPLE = {
  currency: 'SYP',
  deliveryMethod: 'PICKUP',
  requestedDeliveryDate: '2027-01-15',
  lines: [{ itemId: '018f0000-0000-7cc2-9d3e-0000000000a1', quantity: '3' }],
};

@ApiTags('me')
@ApiBearerAuth('authAccessToken')
@Controller('me')
export class MeController {
  constructor(
    @Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort,
    @Inject(AUTH_RPC) private readonly auth: AuthRpcPort,
    @Inject(EXCHANGE_RATES) private readonly exchangeRates: ExchangeRateCache,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * The customer profile behind the token, or `null` when the user has none
   * linked yet. Only `GET /me` answers with the null (it is a legitimate
   * state); every other route needs a customer to scope to.
   */
  private async accountOrNull(
    claims: AccessTokenClaims | undefined,
  ): Promise<CustomerSnapshot | null> {
    if (claims === undefined) {
      throw new UnauthorizedException({
        code: 'customer_required',
        message: 'A signed-in customer is required',
      });
    }
    const payload: CustomerMeMessage = { userId: claims.sub };
    const response = await this.rpc.call<CustomerMeResponse>({
      queue: SALES_CUSTOMERS_ME_RPC,
      request: customerMeMessageSchema,
      payload,
      response: customerMeResponseSchema,
    });
    return response.ok ? response.customer : null;
  }

  /** The customer behind the token; `not_found` when none is linked (M4.3). */
  private async account(claims: AccessTokenClaims | undefined): Promise<CustomerSnapshot> {
    return requireCustomer(await this.accountOrNull(claims));
  }

  @Get()
  @ApiOperation({
    summary: 'Who am I: the verified user and the customer linked to them',
    description:
      'The one call to make after login. `user` is the token’s verified claims ' +
      '(no database read); `customer` is the sales record linked to that user, ' +
      'or `null` when none is linked — in which case `/me/catalog`, ' +
      '`/me/orders` and `/me/statement` answer `404 not_found` until the record ' +
      'exists. `provisioning` says whether it exists yet: PENDING right after ' +
      'registration (retry with backoff; the `auth.user.registered.v1` event ' +
      'creates the row) and READY after. READY does not mean usable — read ' +
      '`customer.status`: PENDING_APPROVAL waits for staff, ACTIVE works, ' +
      'BLOCKED refuses ordering. The full per-state table is the `/me/*` state ' +
      'matrix in docs/api/openapi.md. No permission is required beyond being ' +
      'signed in.',
  })
  @ApiResponse({
    status: 200,
    description: 'The profile: { user, customer, provisioning } with customer nullable',
    schema: zodBodySchema(meProfileResponseSchema),
  })
  @ApiResponse({ status: 401, description: 'Missing, invalid or revoked access token' })
  @ApiResponse({ status: 502, description: 'The sales service did not answer' })
  async me(
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<MeProfile> {
    if (claims === undefined) {
      throw new UnauthorizedException({
        code: 'missing_token',
        message: 'Missing bearer token',
      });
    }
    const customer = await this.accountOrNull(claims);
    return {
      user: {
        userId: claims.sub,
        role: claims.role,
        permissions: claims.permissions,
      },
      customer,
      provisioning: provisioningOf(customer),
    };
  }

  /**
   * Availability for the catalog's items, asked of inventory at ONE unit: the
   * catalog answers "is there any", not "is there enough" — the quantity is
   * only known once the customer picks one, and inventory decides then.
   *
   * Two different things must not look alike:
   *
   * - **inventory does not know an item** (`unknown_item`, with the ids): one
   *   stale price row — an item archived after the price was recorded — is a
   *   `null` line, and the rest of the catalog is still answered. The call is
   *   retried once without those ids, because inventory's refusal carries no
   *   balances for the OTHER items either;
   * - **inventory did not answer at all**: the RPC throws and the route becomes
   *   a 502 (`DomainRpcClient`'s rule). A catalog that quietly showed every
   *   item as unavailable during an outage would be the worst answer: it is
   *   indistinguishable from an empty shelf.
   */
  private async availabilityOf(items: CatalogItem[]): Promise<{
    known: Map<string, { onHand: string; reserved: string; available: string }>;
    unknown: Set<string>;
  }> {
    const known = new Map<string, { onHand: string; reserved: string; available: string }>();
    const unknown = new Set<string>();
    let pending = items.map((item) => item.itemId);

    // At most three rounds: each one drops the ids inventory just refused, so
    // the loop ends when nothing is pending or when inventory keeps naming
    // something already refused (which the filter makes impossible).
    for (let round = 0; round < 3 && pending.length > 0; round += 1) {
      const response = await this.rpc.call<AvailabilityCheckResponse>({
        queue: INVENTORY_AVAILABILITY_CHECK_RPC,
        request: availabilityCheckMessageSchema,
        payload: {
          lines: pending.map((itemId) => ({ itemId, quantity: '1' })),
        },
        response: availabilityCheckResponseSchema,
      });
      if (response.ok) {
        for (const line of response.lines) {
          known.set(line.itemId, {
            onHand: line.onHand,
            reserved: line.reserved,
            available: line.available,
          });
        }
        break;
      }
      for (const itemId of response.itemIds) {
        unknown.add(itemId);
      }
      pending = pending.filter((itemId) => !unknown.has(itemId));
    }
    // Anything still pending after the last round is an id inventory would not
    // price either; the app shows it without a balance rather than with a zero.
    for (const itemId of pending) {
      unknown.add(itemId);
    }

    return { known, unknown };
  }

  /** The item images from inventory, keyed by itemId. A missing entry means
   * inventory does not know the item (the same rows availability calls
   * unknown), and both image fields are then null. */
  private async imagesOf(items: CatalogItem[]): Promise<
    Map<string, { imageKey: string | null; imageUrl: string | null }>
  > {
    const ids = [...new Set(items.map((item) => item.itemId))];
    if (ids.length === 0) return new Map();
    const response = await this.rpc.call<ItemImagesResponse>({
      queue: INVENTORY_ITEMS_IMAGES_RPC,
      request: itemImagesMessageSchema,
      payload: { itemIds: ids },
      response: itemImagesResponseSchema,
    });
    return new Map(
      response.images.map((entry) => [
        entry.itemId,
        { imageKey: entry.imageKey, imageUrl: entry.imageUrl },
      ]),
    );
  }

  /**
   * P0.8: erase the caller's account. The sales service answers first — the
   * ledger and the order table decide whether the account can go — then auth
   * anonymises the user and revokes every session atomically, and publishes
   * the event that anonymises the customer master row. The response carries
   * no data: the token that asked is dead immediately afterwards.
   */
  @Delete()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Delete my account (anonymise it, keep the financial history)',
    description:
      'Refused with `409 balance_not_zero` while the customer owes or is owed ' +
      'in any currency, and with `409 open_orders` while an order is still ' +
      'DRAFT/REQUESTED/CONFIRMED/PARTIALLY_INVOICED. On success the user row ' +
      'is anonymised and SUSPENDED, every session is revoked, the customer ' +
      'master row loses its PII and becomes BLOCKED, and every ledger entry, ' +
      'order, invoice and payment stays as the financial record. ' +
      '`403 account_not_deletable` for STAFF/ADMIN accounts, which are ' +
      'retired through user management. The same token answers 401 on the ' +
      'next request.',
  })
  @ApiResponse({
    status: 200,
    description: 'The account is erased; the session is already revoked',
    schema: zodBodySchema(z.object({ ok: z.literal(true) }).strict()),
    example: { ok: true },
  })
  @ApiResponse({ status: 401, description: 'Missing, invalid or revoked access token' })
  @ApiResponse({
    status: 403,
    description: 'account_not_deletable (a STAFF or ADMIN account)',
  })
  @ApiResponse({
    status: 409,
    description:
      'balance_not_zero (the customer has a non-zero balance in some ' +
      'currency) or open_orders (an order is still in flight)',
  })
  @ApiResponse({ status: 502, description: 'A service did not answer' })
  async deleteMe(
    @CurrentUser() claims: AccessTokenClaims | undefined,
    @Req() request: Request,
  ): Promise<{ ok: true }> {
    if (claims === undefined) {
      throw new UnauthorizedException({
        code: 'missing_token',
        message: 'Missing bearer token',
      });
    }

    const payload: CustomerDeletionCheckMessage = { userId: claims.sub };
    const check = await this.rpc.call<CustomerDeletionCheckResponse>({
      queue: SALES_CUSTOMERS_DELETION_CHECK_RPC,
      request: customerDeletionCheckMessageSchema,
      payload,
      response: customerDeletionCheckResponseSchema,
    });
    if (!check.ok) {
      throwRefusal(check.reason);
    }

    const deleted = await this.auth.deleteAccount({
      userId: claims.sub,
      ...requestContext(request),
    });
    if (!deleted.ok) {
      throwRefusal(deleted.reason === 'forbidden' ? 'account_not_deletable' : deleted.reason);
    }
    return { ok: true };
  }

  @Get('catalog')
  @ApiOperation({
    summary: "The customer's own catalog: their prices, and what is in stock",
    description:
      'Items of the customer’s price list (or the default one), one row per ' +
      'item with its quantity tiers, joined with inventory’s availability at ' +
      'one unit. Nothing here can name another customer’s list.',
  })
  // P0.1: every parameter names its type. An `@ApiQuery` without `schema`
  // publishes `schema: {}`, which a client generator cannot type; a query
  // string always carries strings.
  @ApiQuery({
    name: 'currency',
    required: false,
    schema: { type: 'string', example: 'SYP' },
    description:
      'Preferred currency. An item without a price row in it is converted ' +
      'from the other configured currency at the current official rate, so ' +
      'both selections show the same items priced in the selected currency; ' +
      'without a rate it falls back to the base currency (or its first priced ' +
      'currency). Each item carries the currency it is priced in.',
  })
  @ApiQuery({
    name: 'search',
    required: false,
    schema: { type: 'string' },
    description: 'Matches the SKU or the name.',
  })
  @ApiQuery({
    name: 'categoryId',
    required: false,
    schema: { type: 'string', format: 'uuid' },
    description: 'Only priced items in this inventory category.',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 200, default: 100 },
  })
  @ApiQuery({
    name: 'offset',
    required: false,
    schema: { type: 'integer', minimum: 0, default: 0 },
  })
      @ApiResponse({
    status: 200,
    description:
      'The catalog: { customerId, priceListId, priceListCode, items, unpriced, ' +
      'categories, total, limit, offset }, each item carrying `availability` ' +
      '(onHand, reserved, available) or `null` when inventory does not know that ' +
      'item, plus `categoryId`, `imageKey` and the signed `imageUrl` (both `null` ' +
      'without an image).',
    schema: zodBodySchema(catalogResponseSchema),
  })
  @ApiResponse({
    status: 502,
    description:
      'Inventory did not answer at all — every `availability` stays unknown ' +
      'instead of being reported as unavailable',
  })
  @ApiResponse({ status: 404, description: 'No customer account for this user' })
  @ApiResponse({ status: 422, description: 'no_price_list' })
  @ApiResponse({ status: 502, description: 'A service did not answer' })
  async catalog(
    @Query(new ZodValidationPipe(meCatalogQuerySchema))
    query: z.infer<typeof meCatalogQuerySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{
    customerId: string;
    priceListId: string | null;
    priceListCode: string | null;
    items: Array<
      CatalogItem & {
        availability: {
          onHand: string;
          reserved: string;
          available: string;
        } | null;
        imageKey: string | null;
        imageUrl: string | null;
        categoryId: string | null;
      }
    >;
    unpriced: Array<{ itemId: string; itemSku: string; itemName: string }>;
    categories: Array<{ categoryId: string; name: string }>;
    total: number;
    limit: number;
    offset: number;
  }> {
    const customer = await this.account(claims);
    const conversionRate = conversionRateOf(this.exchangeRates, this.config);
    const payload: CatalogItemsMessage = {
      customerId: customer.customerId,
      ...(query.currency === undefined ? {} : { currency: query.currency }),
      ...(query.search === undefined ? {} : { search: query.search }),
      limit: query.limit,
      offset: query.offset,
      ...(conversionRate === undefined ? {} : { conversionRate }),
    };
    // Read the whole priced list so the category filter and unpriced check see
    // every priced item, then return only the requested page.
    const [catalog, categoryInfo] = await Promise.all([
      this.allPricedItems(payload),
      this.categoryInfoOf(),
    ]);
    // The customer app sells only what the factory produces: priced rows for
    // raw materials, consumables or traded goods never reach it, even when a
    // price list still carries them.
    const sellable = catalog.items.filter((item) =>
      categoryInfo.finishedIds.has(item.itemId),
    );
    const pricedIds = new Set(sellable.map((item) => item.itemId));
    const filtered =
      query.categoryId === undefined
        ? sellable
        : sellable.filter(
            (item) => categoryInfo.byItem.get(item.itemId) === query.categoryId,
          );
    const pageItems = filtered.slice(query.offset, query.offset + query.limit);
    const [availability, images] = await Promise.all([
      this.availabilityOf(pageItems),
      this.imagesOf(pageItems),
    ]);
    const unpriced = this.unpricedOf(
      categoryInfo.finished,
      pricedIds,
      query.search,
      query.categoryId,
    );
    const usedCategories = new Set(
      sellable
        .map((item) => categoryInfo.byItem.get(item.itemId))
        .filter((id): id is string => id !== undefined),
    );
    return {
      customerId: catalog.customerId,
      priceListId: catalog.priceListId,
      priceListCode: catalog.priceListCode,
      items: pageItems.map((item) => {
        const image = images.get(item.itemId);
        return {
          ...item,
          // null means "inventory does not know this item"; an outage is a 502,
          // so a null is never read as "we could not ask".
          availability: availability.known.get(item.itemId) ?? null,
          imageKey: image?.imageKey ?? null,
          imageUrl: image?.imageUrl ?? null,
          categoryId: categoryInfo.byItem.get(item.itemId) ?? null,
        };
      }),
      unpriced,
      categories: categoryInfo.categories
        .filter((category) => usedCategories.has(category.categoryId))
        .map((category) => ({ categoryId: category.categoryId, name: category.name })),
      total: filtered.length,
      limit: query.limit,
      offset: query.offset,
    };
  }

  /**
   * Active factory-made items (FINISHED_GOOD), their categories and the active
   * categories. Only these items may appear in the customer catalogue. The
   * item list is read first and its failure propagates, so an inventory outage
   * stays a 502 instead of an empty shelf; the category chips are a convenience
   * and may degrade on their own.
   */
  private async categoryInfoOf(): Promise<{
    byItem: Map<string, string>;
    categories: Array<{ categoryId: string; name: string; sortOrder: number }>;
    finishedIds: Set<string>;
    finished: Array<{
      itemId: string;
      sku: string;
      name: string;
      nameEn: string | null;
      categoryId: string | null;
    }>;
  }> {
    const byItem = new Map<string, string>();
    const finishedIds = new Set<string>();
    const finished: Array<{
      itemId: string;
      sku: string;
      name: string;
      nameEn: string | null;
      categoryId: string | null;
    }> = [];
    const categories: Array<{ categoryId: string; name: string; sortOrder: number }> = [];
    for (let offset = 0; offset < 20 * 100; offset += 100) {
      const reply = await this.rpc.call<ItemsListResponse>({
        queue: INVENTORY_ITEMS_LIST_RPC,
        request: itemsListMessageSchema,
        payload: { type: 'FINISHED_GOOD', includeArchived: false, limit: 100, offset },
        response: itemsListResponseSchema,
      });
      for (const item of reply.items) {
        finishedIds.add(item.itemId);
        if (item.categoryId != null) byItem.set(item.itemId, item.categoryId);
        finished.push({
          itemId: item.itemId,
          sku: item.sku,
          name: item.name,
          nameEn: item.nameEn,
          categoryId: item.categoryId,
        });
      }
      if (offset + reply.items.length >= reply.total || reply.items.length === 0) break;
    }
    try {
      for (let offset = 0; offset < 20 * 100; offset += 100) {
        const reply = await this.rpc.call<CategoriesListResponse>({
          queue: INVENTORY_CATEGORIES_LIST_RPC,
          request: categoriesListMessageSchema,
          payload: { includeInactive: false, limit: 100, offset },
          response: categoriesListResponseSchema,
        });
        for (const category of reply.categories) {
          categories.push({
            categoryId: category.categoryId,
            name: category.name,
            sortOrder: category.sortOrder,
          });
        }
        if (offset + reply.categories.length >= reply.total || reply.categories.length === 0) break;
      }
    } catch {
      // Category chips are a convenience; a catalog with prices still works.
    }
    categories.sort(
      (left, right) => left.sortOrder - right.sortOrder || left.name.localeCompare(right.name),
    );
    return { byItem, categories, finishedIds, finished };
  }

  /** Every priced row of the customer's list matching the query, page by page. */
  private async allPricedItems(
    payload: CatalogItemsMessage,
  ): Promise<Extract<CatalogItemsResponse, { ok: true }>> {
    const pageSize = 200;
    const first = await this.rpc.call<CatalogItemsResponse>({
      queue: SALES_CATALOG_ITEMS_RPC,
      request: catalogItemsMessageSchema,
      payload: { ...payload, limit: pageSize, offset: 0 },
      response: catalogItemsResponseSchema,
    });
    if (!first.ok) {
      throwRefusal(first.reason);
    }
    const items = [...first.items];
    while (items.length < first.total && items.length < 5_000) {
      const next = await this.rpc.call<CatalogItemsResponse>({
        queue: SALES_CATALOG_ITEMS_RPC,
        request: catalogItemsMessageSchema,
        payload: { ...payload, limit: pageSize, offset: items.length },
        response: catalogItemsResponseSchema,
      });
      if (!next.ok) {
        throwRefusal(next.reason);
      }
      if (next.items.length === 0) break;
      items.push(...next.items);
    }
    return { ...first, items };
  }

  /**
   * Active factory-made items with no price row in the customer's list. It
   * reuses the item snapshots already read for the category map, so naming
   * these items costs no extra broker round trip.
   */
  private unpricedOf(
    finished: ReadonlyArray<{
      itemId: string;
      sku: string;
      name: string;
      nameEn: string | null;
      categoryId: string | null;
    }>,
    pricedIds: ReadonlySet<string>,
    search: string | undefined,
    categoryId: string | undefined,
  ): Array<{ itemId: string; itemSku: string; itemName: string }> {
    const needle = search?.toLowerCase();
    return finished
      .filter((item) => {
        if (pricedIds.has(item.itemId)) return false;
        if (categoryId !== undefined && item.categoryId !== categoryId) return false;
        if (needle === undefined) return true;
        return (
          item.sku.toLowerCase().includes(needle) ||
          item.name.toLowerCase().includes(needle) ||
          (item.nameEn?.toLowerCase().includes(needle) ?? false)
        );
      })
      .map((item) => ({ itemId: item.itemId, itemSku: item.sku, itemName: item.name }));
  }

  @Get('orders')
  @ApiOperation({
    summary: "This customer's orders, newest first, paginated",
    description:
      'Always scoped to the session’s customer, never to a query parameter. ' +
      'The page is `{ orders, total, limit, offset }`: `total` counts every ' +
      'matching order BEFORE pagination, so `offset + orders.length < total` ' +
      'means another page exists. The customer’s own action per status is ' +
      '`cancel` while DRAFT, REQUESTED or CONFIRMED (the full matrix is ' +
      '`orderStates` in `GET /v1/config`); every other status is terminal.',
  })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: orderStatusSchema.options,
    description: 'Only orders in this status.',
  })
  @ApiQuery({ name: 'search', required: false, schema: { type: 'string' }, description: 'Matches the order number or the customer note.' })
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
  @ApiResponse({ status: 200, description: 'The page of this customer’s orders' })
  @ApiResponse({ status: 404, description: 'No customer account for this user' })
  async orders(
    @Query(new ZodValidationPipe(meOrdersQuerySchema))
    query: z.infer<typeof meOrdersQuerySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<Omit<OrdersListResponse, 'ok'>> {
    const customer = await this.account(claims);
    const payload: OrdersListMessage = {
      ...query,
      customerId: customer.customerId,
    };
    return this.rpc.callWithoutOk<OrdersListResponse>({
      queue: SALES_ORDERS_LIST_RPC,
      request: ordersListMessageSchema,
      payload,
      response: ordersListResponseSchema,
    });
  }

  @Post('orders')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Place an order: it starts REQUESTED and staff are alerted',
    description:
      'The source is the gateway’s (CUSTOMER_APP) and the customer is the ' +
      'session’s. A manual unitPrice is refused: the catalog prices the line. ' +
      'A PICKUP order must include requestedDeliveryDate so the factory knows ' +
      'when it is coming; a DELIVERY order may omit it.',
  })
  @ApiBody({
    schema: zodBodySchema(createOrderBodySchema),
    examples: { pickup: { summary: 'Three cartons', value: ORDER_EXAMPLE } },
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description:
      'Strongly recommended, and the app should always send one: the same key ' +
      'replays the first order instead of placing a second one when a submit ' +
      'is retried (offline retry, double tap). Optional so a client that omits ' +
      'it keeps working; ' +
      KEY_DESCRIPTION,
    schema: { type: 'string', example: 'order-submit-018f0000-c1' },
  })
  @ApiResponse({ status: 201, description: 'The REQUESTED order' })
  @ApiResponse({ status: 403, description: 'A manual price without its claim' })
  @ApiResponse({ status: 422, description: 'Unknown item, no price or bad money' })
  @ApiResponse({ status: 409, description: 'key_conflict or request_in_progress' })
  async createOrder(
    @Body(new ZodValidationPipe(createOrderBodySchema))
    body: z.infer<typeof createOrderBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
    @Headers('idempotency-key') idempotencyKey?: string,
    @Req() request?: { body?: unknown },
  ): Promise<{ order: OrderSnapshot }> {
    const key = optionalKey(idempotencyKey);

    const forbidden = forbiddenOrderFields(request?.body);
    if (forbidden.length > 0) {
      throwRefusal(
        'forbidden_field',
        `set by the server, not the customer: ${forbidden.join(', ')}`,
      );
    }
    if (body.lines.some((line) => line.discountAmount !== undefined)) {
      throwRefusal('forbidden_field', 'a line discount is set by the server');
    }

    const customer = await this.account(claims);
    assertOrderable(customer);
    if (body.lines.some((line) => line.unitPrice !== undefined)) {
      assertClaim(claims, 'sales:override-price', 'a manual line price');
    }
    const conversionRate = conversionRateOf(this.exchangeRates, this.config);
    const fxRate = defaultDocumentFxRate(
      this.exchangeRates,
      this.config,
      body.currency,
    );
    const payload: OrderCreateMessage = {
      ...body,
      source: 'CUSTOMER_APP',
      customerId: customer.customerId,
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

  @Post('orders/:orderId/cancel')
  @HttpCode(HttpStatus.OK)
  @ApiParam({ name: 'orderId', format: 'uuid' })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: KEY_DESCRIPTION,
    schema: { type: 'string', example: 'order-cancel-018f0000-c1' },
  })
  @ApiOperation({
    summary: 'Cancel one of this customer’s orders',
    description:
      'Allowed while the order is DRAFT, REQUESTED or CONFIRMED; anything ' +
      'later is `409 not_cancellable` (an invoiced order is unwound by a ' +
      'return, not a cancellation). Another customer’s order id is `404`, ' +
      'never `403`: the scope is `not_found`. Idempotent on the key.',
  })
  @ApiBody({ schema: zodBodySchema(customerCancelBodySchema) })
  @ApiResponse({ status: 200, description: 'The CANCELLED order' })
  @ApiResponse({ status: 400, description: 'A missing or malformed Idempotency-Key' })
  @ApiResponse({ status: 404, description: 'not_found (or not this customer’s order)' })
  @ApiResponse({ status: 409, description: 'not_cancellable, key_conflict or request_in_progress' })
  async cancelOrder(
    @Param('orderId', new ZodValidationPipe(orderIdSchema)) orderId: string,
    @Body(new ZodValidationPipe(customerCancelBodySchema))
    body: z.infer<typeof customerCancelBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<{ order: OrderSnapshot }> {
    const customer = await this.account(claims);
    const payload: OrderCancelMessage = {
      orderId,
      customerId: customer.customerId,
      ...(body.reason === undefined ? {} : { reason: body.reason }),
      idempotencyKey: requiredKey(idempotencyKey),
      actor: actorOf(claims),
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

  @Get('orders/:orderId')
  @ApiParam({ name: 'orderId', format: 'uuid' })
  @ApiOperation({
    summary: "One of this customer's orders",
    description: 'Another customer’s order id is 404: the scope is `not_found`.',
  })
  @ApiResponse({ status: 200, description: 'The order with its lines' })
  @ApiResponse({ status: 404, description: 'not_found (or not this customer’s)' })
  async order(
    @Param('orderId', new ZodValidationPipe(orderIdSchema)) orderId: string,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ order: OrderSnapshot }> {
    const customer = await this.account(claims);
    const payload: OrderGetMessage = {
      orderId,
      customerId: customer.customerId,
    };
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

  @Get('statement')
  @ApiOperation({
    summary: "This customer's statement in one currency",
    description:
      'openingBalance + the window entries = closingBalance; format=CSV also ' +
      'returns the rendered document.',
  })
  @ApiQuery({ name: 'currency', required: true, schema: { type: 'string', example: 'SYP' } })
  @ApiQuery({ name: 'from', required: false, schema: { type: 'string', format: 'date' } })
  @ApiQuery({ name: 'to', required: false, schema: { type: 'string', format: 'date' } })
  @ApiQuery({
    name: 'format',
    required: false,
    enum: salesStatementFormatSchema.options,
    description: 'JSON (default) or CSV.',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 500 },
    description: 'Entries per page (default 200, max 500).',
  })
  @ApiQuery({
    name: 'cursor',
    required: false,
    schema: { type: 'string' },
    description: 'Opaque keyset cursor from nextCursor.',
  })
  @ApiResponse({ status: 200, description: 'The statement' })
  @ApiResponse({ status: 404, description: 'No customer account for this user' })
  @ApiResponse({ status: 422, description: 'invalid_currency' })
  async statement(
    @Query(new ZodValidationPipe(statementQuerySchema))
    query: z.infer<typeof statementQuerySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<Omit<Extract<SalesStatementResponse, { ok: true }>, 'ok'>> {
    const customer = await this.account(claims);
    const payload: SalesStatementMessage = {
      ...query,
      customerId: customer.customerId,
    };
    const response = await this.rpc.call<SalesStatementResponse>({
      queue: SALES_CUSTOMERS_STATEMENT_RPC,
      request: salesStatementMessageSchema,
      payload,
      response: salesStatementResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    // A statement's refusal carries a reason, so the narrowing has to happen
    // here; every other route hands the whole reply to `callWithoutOk`.
    const { ok: _ok, ...statement } = response;
    return statement;
  }
}
