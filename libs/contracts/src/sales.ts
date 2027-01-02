import { z } from 'zod';

// The method and the document status of a receipt are the same enums a
// supplier payment uses (06-procurement.md); one definition serves both.
import {
  agingBucketSchema,
  paymentDocStatusSchema,
  paymentMethodSchema,
} from './procurement.js';

/**
 * The sales master-data RPCs of docs/tasks/m4.md M4.2 (`sales.customers.*`,
 * `sales.price-lists.*`) over docs/design/08-sales.md. Same conventions as the
 * procurement and production contracts: the message name IS the queue name,
 * payloads are plain validated objects, every schema is `.strict()`, and a
 * business refusal is `{ ok: false, reason }` rather than a transport error.
 *
 * Permissions: `sales:read` and `sales:write` are JWT claims the gateway
 * checks before a message is sent (M4.11); sales has no users table, so the
 * service records the actor on the audit columns and decides nothing about
 * authorization.
 */

export const SALES_CUSTOMERS_CREATE_RPC = 'sales.customers.create';
export const SALES_CUSTOMERS_UPDATE_RPC = 'sales.customers.update';
export const SALES_CUSTOMERS_GET_RPC = 'sales.customers.get';
export const SALES_CUSTOMERS_LIST_RPC = 'sales.customers.list';
export const SALES_CUSTOMERS_APPROVE_RPC = 'sales.customers.approve';
export const SALES_CUSTOMERS_MERGE_RPC = 'sales.customers.merge';
/**
 * The customer behind a token (M4.11): M4.3 links a self-registered account to
 * its customer record through the unique `userId`, so `sub` is enough to find
 * it — and it is the ONLY input, which is what keeps `/v1/me/*` from being
 * addressable on someone else's behalf.
 */
export const SALES_CUSTOMERS_ME_RPC = 'sales.customers.me';
/** P0.8: may this account be erased, or does money/open orders say no? */
export const SALES_CUSTOMERS_DELETION_CHECK_RPC = 'sales.customers.deletion-check';
export const SALES_PRICE_LISTS_CREATE_RPC = 'sales.price-lists.create';
export const SALES_PRICE_LISTS_UPDATE_RPC = 'sales.price-lists.update';
export const SALES_PRICE_LISTS_GET_RPC = 'sales.price-lists.get';
export const SALES_PRICE_LISTS_LIST_RPC = 'sales.price-lists.list';
export const SALES_PRICE_LISTS_UPSERT_ITEM_RPC = 'sales.price-lists.items.upsert';
export const SALES_PRICE_LISTS_REMOVE_ITEM_RPC = 'sales.price-lists.items.remove';
export const SALES_ORDERS_CREATE_RPC = 'sales.orders.create';
export const SALES_ORDERS_GET_RPC = 'sales.orders.get';
export const SALES_ORDERS_LIST_RPC = 'sales.orders.list';
export const SALES_ORDERS_CONFIRM_RPC = 'sales.orders.confirm';
export const SALES_ORDERS_CANCEL_RPC = 'sales.orders.cancel';
export const SALES_ORDERS_REJECT_RPC = 'sales.orders.reject';
export const SALES_INVOICES_CREATE_RPC = 'sales.invoices.create';
export const SALES_INVOICES_GET_RPC = 'sales.invoices.get';
export const SALES_INVOICES_LIST_RPC = 'sales.invoices.list';
export const SALES_INVOICES_CONFIRM_RPC = 'sales.invoices.confirm';
export const SALES_PAYMENTS_CREATE_RPC = 'sales.payments.create';
export const SALES_PAYMENTS_VOID_RPC = 'sales.payments.void';
export const SALES_PAYMENTS_GET_RPC = 'sales.payments.get';
export const SALES_PAYMENTS_LIST_RPC = 'sales.payments.list';
export const SALES_CASH_SALES_CREATE_RPC = 'sales.cash-sales.create';

/**
 * The stuck-invoice monitor (M4.7.2, flow 1 step 5). A CronJob calls it with
 * no body; it finds invoices left in `CONFIRMING` longer than
 * `olderThanMinutes` and republishes `sales.invoice.submitted.v1` for each — a
 * fresh event id with the same deterministic `idempotencyKey`, so inventory
 * re-answers without moving stock twice. Each attempt is recorded in
 * `status_history`, which also throttles the next run.
 */
export const SALES_INVOICES_MONITOR_RPC = 'sales.invoices.monitor';

/** Cancels a confirmed invoice (M4.9, 08-sales.md rule 4). */
export const SALES_INVOICES_CANCEL_RPC = 'sales.invoices.cancel';

/** Confirms a return against an invoice (M4.9, 08-sales.md rule 5). */
export const SALES_RETURNS_CREATE_RPC = 'sales.returns.create';
export const SALES_RETURNS_GET_RPC = 'sales.returns.get';
export const SALES_RETURNS_LIST_RPC = 'sales.returns.list';
/** Republishing the restock of a return inventory refused (M4.9.1). */
export const SALES_RETURNS_RETRY_RPC = 'sales.returns.retry';
/** The stuck-return monitor (M4.9.3), called by a CronJob. */
export const SALES_RETURNS_MONITOR_RPC = 'sales.returns.monitor';

/** The caller, recorded as `createdBy`/`updatedBy`/`updatedBy` of the item. */
const actorField = z.object({ userId: z.uuid() }).strict();

/**
 * JWT permission claims the gateway forwards when the answer carries costs
 * (M4.11). Sales shapes the answer — `cogsBase` and every line's
 * `unitCostBase` become null without `costs:read` — exactly as inventory does
 * for a balance (ADR-025): one rule, in the service that owns the numbers.
 */
const permissionsField = z
  .array(z.string().min(1).max(120))
  .max(64)
  .optional();

/** `customers.code` and `price_lists.code`. */
const codeSchema = z
  .string()
  .trim()
  .min(1)
  .max(20)
  .regex(/^[A-Za-z0-9._-]+$/, 'must be letters, digits, dot, dash or underscore');

/** ISO 4217 as the design stores it: `CHAR(3)`. */
export const salesCurrencySchema = z
  .string()
  .trim()
  .regex(/^[A-Z]{3}$/, 'must be a three-letter ISO 4217 code');

/** dec(18,2) on the wire. */
const amountSchema = z
  .string()
  .trim()
  .regex(/^\d{1,16}(\.\d{1,2})?$/, 'must be an amount with at most two decimals');

/** dec(18,6) on the wire: unit prices. */
const priceSchema = z
  .string()
  .trim()
  .regex(/^\d{1,12}(\.\d{1,6})?$/, 'must be a price with at most six decimals');

/** dec(18,3) on the wire: quantity tiers, which are positive (min_qty > 0). */
const quantitySchema = z
  .string()
  .trim()
  .regex(/^\d{1,15}(\.\d{1,3})?$/, 'must be a quantity with at most three decimals')
  .refine((value) => Number(value) > 0, 'must be greater than zero');

export const customerTypeSchema = z.enum(['WHOLESALE', 'RETAIL', 'WALK_IN']);
export type ContractCustomerType = z.infer<typeof customerTypeSchema>;

/**
 * `MERGED` is set by the merge of M4.3; a customer document never moves back
 * out of it.
 */
export const customerStatusSchema = z.enum([
  'PENDING_APPROVAL',
  'ACTIVE',
  'BLOCKED',
  'MERGED',
]);
export type ContractCustomerStatus = z.infer<typeof customerStatusSchema>;

export const customerSnapshotSchema = z
  .object({
    customerId: z.uuid(),
    code: z.string().min(1).max(20),
    type: customerTypeSchema,
    status: customerStatusSchema,
    name: z.string().min(1).max(160),
    contactName: z.string().max(120).nullable(),
    phone: z.string().max(20).nullable(),
    email: z.string().max(254).nullable(),
    address: z.string().nullable(),
    city: z.string().max(80).nullable(),
    /** CUSTOMER user in `auth` (soft reference). */
    userId: z.uuid().nullable(),
    priceListId: z.uuid().nullable(),
    /** null = no limit, 0 = cash only. */
    creditLimitBase: z.string().nullable(),
    paymentTermsDays: z.number().int().nullable(),
    taxNumber: z.string().max(40).nullable(),
    mergedIntoId: z.uuid().nullable(),
    notes: z.string().nullable(),
  })
  .strict();

export type CustomerSnapshot = z.infer<typeof customerSnapshotSchema>;

export const customerCreateMessageSchema = z
  .object({
    actor: actorField,
    code: codeSchema,
    type: customerTypeSchema,
    /**
     * Staff create master data that is immediately usable; self-registration
     * (M4.3) passes PENDING_APPROVAL explicitly.
     */
    status: customerStatusSchema.optional(),
    name: z.string().trim().min(1).max(160),
    contactName: z.string().trim().min(1).max(120).optional(),
    phone: z.string().trim().min(6).max(20).optional(),
    email: z.email().max(254).optional(),
    address: z.string().trim().max(4_000).optional(),
    city: z.string().trim().min(1).max(80).optional(),
    userId: z.uuid().optional(),
    priceListId: z.uuid().optional(),
    creditLimitBase: amountSchema.optional(),
    paymentTermsDays: z.number().int().min(0).max(365).optional(),
    taxNumber: z.string().trim().min(1).max(40).optional(),
    notes: z.string().trim().max(4_000).optional(),
  })
  .strict();

export type CustomerCreateMessage = z.infer<typeof customerCreateMessageSchema>;

export const customerCreateResponseSchema = z.union([
  z.object({ ok: z.literal(true), customer: customerSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['duplicate_code', 'unknown_price_list', 'duplicate_user']),
    })
    .strict(),
]);

export type CustomerCreateResponse = z.infer<typeof customerCreateResponseSchema>;

/** Absent = unchanged, `null` = cleared (the item-update convention). */
export const customerUpdateMessageSchema = z
  .object({
    actor: actorField,
    customerId: z.uuid(),
    code: codeSchema.optional(),
    type: customerTypeSchema.optional(),
    status: customerStatusSchema.optional(),
    name: z.string().trim().min(1).max(160).optional(),
    contactName: z.string().trim().min(1).max(120).nullable().optional(),
    phone: z.string().trim().min(6).max(20).nullable().optional(),
    email: z.email().max(254).nullable().optional(),
    address: z.string().trim().max(4_000).nullable().optional(),
    city: z.string().trim().min(1).max(80).nullable().optional(),
    priceListId: z.uuid().nullable().optional(),
    creditLimitBase: amountSchema.nullable().optional(),
    paymentTermsDays: z.number().int().min(0).max(365).nullable().optional(),
    taxNumber: z.string().trim().min(1).max(40).nullable().optional(),
    notes: z.string().trim().max(4_000).nullable().optional(),
  })
  .strict();

export type CustomerUpdateMessage = z.infer<typeof customerUpdateMessageSchema>;

export const customerUpdateResponseSchema = z.union([
  z.object({ ok: z.literal(true), customer: customerSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'not_found',
        'duplicate_code',
        'unknown_price_list',
        'merged_customer',
      ]),
    })
    .strict(),
]);

export type CustomerUpdateResponse = z.infer<typeof customerUpdateResponseSchema>;

export const customerGetMessageSchema = z
  .object({ customerId: z.uuid() })
  .strict();

export type CustomerGetMessage = z.infer<typeof customerGetMessageSchema>;

export const customerGetResponseSchema = z.union([
  z.object({ ok: z.literal(true), customer: customerSnapshotSchema }).strict(),
  z.object({ ok: z.literal(false), reason: z.literal('not_found') }).strict(),
]);

export type CustomerGetResponse = z.infer<typeof customerGetResponseSchema>;

/**
 * Staff approval of a self-registered customer (M4.3, 08-sales.md rule 6):
 * the type and the price list are the staff member's decision, and the
 * account behind the customer is what makes the approval meaningful — a
 * customer without a `userId` is not waiting for one (`not_registered`).
 * `locale` is the language of the approval email.
 */
export const customerApproveMessageSchema = z
  .object({
    actor: actorField,
    customerId: z.uuid(),
    type: customerTypeSchema,
    priceListId: z.uuid().optional(),
    locale: z.enum(['ar', 'en']).default('ar'),
  })
  .strict();

export type CustomerApproveMessage = z.infer<
  typeof customerApproveMessageSchema
>;

export const customerApproveResponseSchema = z.union([
  z.object({ ok: z.literal(true), customer: customerSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'not_found',
        'merged_customer',
        'unknown_price_list',
        'not_registered',
      ]),
    })
    .strict(),
]);

export type CustomerApproveResponse = z.infer<
  typeof customerApproveResponseSchema
>;

/**
 * Merge a self-registered customer into an existing one (rule 6): the
 * `userId` moves to the target, the source stays as a `MERGED` tombstone
 * pointing at it, and only one active record keeps the account.
 */
export const customerMergeMessageSchema = z
  .object({
    actor: actorField,
    customerId: z.uuid(),
    intoCustomerId: z.uuid(),
  })
  .strict();

export type CustomerMergeMessage = z.infer<typeof customerMergeMessageSchema>;

export const customerMergeResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      customer: customerSnapshotSchema,
      merged: customerSnapshotSchema,
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'not_found',
        'self_merge',
        'merged_customer',
        'not_registered',
        'target_not_available',
        'target_has_user',
      ]),
    })
    .strict(),
]);

export type CustomerMergeResponse = z.infer<typeof customerMergeResponseSchema>;

export const customersListMessageSchema = z
  .object({
    /** Matches the code, the name, the contact, the phone or the email. */
    search: z.string().trim().min(1).max(120).optional(),
    type: customerTypeSchema.optional(),
    status: customerStatusSchema.optional(),
    priceListId: z.uuid().optional(),
    /** Merged records are dead by design; the default list hides them. */
    includeMerged: z.boolean().default(false),
    limit: z.int().min(1).max(200).default(50),
    offset: z.int().min(0).default(0),
  })
  .strict();

export type CustomersListMessage = z.infer<typeof customersListMessageSchema>;

export const customersListResponseSchema = z
  .object({
    ok: z.literal(true),
    customers: z.array(customerSnapshotSchema),
    total: z.int().min(0),
    limit: z.int().min(1),
    offset: z.int().min(0),
  })
  .strict();

export type CustomersListResponse = z.infer<typeof customersListResponseSchema>;

/* ─── price lists ─────────────────────────────────────────────────────────── */

export const priceListItemSnapshotSchema = z
  .object({
    itemId: z.uuid(),
    itemSku: z.string().min(1).max(40),
    itemName: z.string().min(1).max(160),
    currency: z.string().length(3),
    /** The tier's floor; the applied price is the highest tier at or below. */
    minQty: z.string(),
    unitPrice: z.string(),
    updatedAt: z.iso.datetime({ offset: true }),
  })
  .strict();

export type PriceListItemSnapshot = z.infer<
  typeof priceListItemSnapshotSchema
>;

export const priceListSnapshotSchema = z
  .object({
    priceListId: z.uuid(),
    code: z.string().min(1).max(20),
    name: z.string().min(1).max(80),
    isDefault: z.boolean(),
    isActive: z.boolean(),
  })
  .strict();

export type PriceListSnapshot = z.infer<typeof priceListSnapshotSchema>;

/** `get` and every write answer the list with its items. */
export const priceListDetailSchema = priceListSnapshotSchema
  .extend({ items: z.array(priceListItemSnapshotSchema) })
  .strict();

export type PriceListDetail = z.infer<typeof priceListDetailSchema>;

/** One price per (item, currency, quantity tier). */
export const priceListItemInputSchema = z
  .object({
    itemId: z.uuid(),
    currency: salesCurrencySchema,
    minQty: quantitySchema.default('1'),
    unitPrice: priceSchema,
  })
  .strict();

export type PriceListItemInput = z.infer<typeof priceListItemInputSchema>;

export const priceListCreateMessageSchema = z
  .object({
    actor: actorField,
    code: codeSchema,
    name: z.string().trim().min(1).max(80),
    isDefault: z.boolean().optional(),
    isActive: z.boolean().optional(),
    items: z.array(priceListItemInputSchema).min(1).max(200).optional(),
  })
  .strict();

export type PriceListCreateMessage = z.infer<typeof priceListCreateMessageSchema>;

export const priceListCreateResponseSchema = z.union([
  z.object({ ok: z.literal(true), priceList: priceListDetailSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'duplicate_code',
        'unknown_item',
        'archived_item',
        'duplicate_item_tier',
      ]),
    })
    .strict(),
]);

export type PriceListCreateResponse = z.infer<
  typeof priceListCreateResponseSchema
>;

/** Items are changed through the two item RPCs, never by replacement here. */
export const priceListUpdateMessageSchema = z
  .object({
    actor: actorField,
    priceListId: z.uuid(),
    code: codeSchema.optional(),
    name: z.string().trim().min(1).max(80).optional(),
    isDefault: z.boolean().optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

export type PriceListUpdateMessage = z.infer<typeof priceListUpdateMessageSchema>;

export const priceListUpdateResponseSchema = z.union([
  z.object({ ok: z.literal(true), priceList: priceListDetailSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'duplicate_code']),
    })
    .strict(),
]);

export type PriceListUpdateResponse = z.infer<
  typeof priceListUpdateResponseSchema
>;

export const priceListGetMessageSchema = z
  .object({ priceListId: z.uuid() })
  .strict();

export type PriceListGetMessage = z.infer<typeof priceListGetMessageSchema>;

export const priceListGetResponseSchema = z.union([
  z.object({ ok: z.literal(true), priceList: priceListDetailSchema }).strict(),
  z.object({ ok: z.literal(false), reason: z.literal('not_found') }).strict(),
]);

export type PriceListGetResponse = z.infer<typeof priceListGetResponseSchema>;

export const priceListsListMessageSchema = z
  .object({
    search: z.string().trim().min(1).max(120).optional(),
    includeInactive: z.boolean().default(false),
    limit: z.int().min(1).max(200).default(50),
    offset: z.int().min(0).default(0),
  })
  .strict();

export type PriceListsListMessage = z.infer<typeof priceListsListMessageSchema>;

export const priceListsListResponseSchema = z
  .object({
    ok: z.literal(true),
    priceLists: z.array(priceListSnapshotSchema),
    total: z.int().min(0),
    limit: z.int().min(1),
    offset: z.int().min(0),
  })
  .strict();

export type PriceListsListResponse = z.infer<
  typeof priceListsListResponseSchema
>;

/**
 * Sets or replaces the price of one (item, currency, minQty) on a list; the
 * inventory SKU and name are resolved by the service, never sent by the
 * caller.
 */
export const priceListItemUpsertMessageSchema = z
  .object({
    actor: actorField,
    priceListId: z.uuid(),
    items: z.array(priceListItemInputSchema).min(1).max(200),
  })
  .strict();

export type PriceListItemUpsertMessage = z.infer<
  typeof priceListItemUpsertMessageSchema
>;

export const priceListItemUpsertResponseSchema = z.union([
  z.object({ ok: z.literal(true), priceList: priceListDetailSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'unknown_item', 'archived_item']),
    })
    .strict(),
]);

export type PriceListItemUpsertResponse = z.infer<
  typeof priceListItemUpsertResponseSchema
>;

/** Removes one tier; `minQty` defaults to the base tier of 1. */
export const priceListItemRemoveMessageSchema = z
  .object({
    actor: actorField,
    priceListId: z.uuid(),
    itemId: z.uuid(),
    currency: salesCurrencySchema,
    minQty: quantitySchema.default('1'),
  })
  .strict();

export type PriceListItemRemoveMessage = z.infer<
  typeof priceListItemRemoveMessageSchema
>;

export const priceListItemRemoveResponseSchema = z.union([
  z.object({ ok: z.literal(true), priceList: priceListDetailSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'item_not_found']),
    })
    .strict(),
]);

export type PriceListItemRemoveResponse = z.infer<
  typeof priceListItemRemoveResponseSchema
>;

/* ─── parsers ─────────────────────────────────────────────────────────────── */

export function parseCustomerCreateMessage(
  value: unknown,
): CustomerCreateMessage {
  return customerCreateMessageSchema.parse(value);
}

export function parseCustomerUpdateMessage(
  value: unknown,
): CustomerUpdateMessage {
  return customerUpdateMessageSchema.parse(value);
}

export function parseCustomerGetMessage(value: unknown): CustomerGetMessage {
  return customerGetMessageSchema.parse(value);
}

export function parseCustomersListMessage(
  value: unknown,
): CustomersListMessage {
  return customersListMessageSchema.parse(value);
}

export function parseCustomerApproveMessage(
  value: unknown,
): CustomerApproveMessage {
  return customerApproveMessageSchema.parse(value);
}

export function parseCustomerMergeMessage(
  value: unknown,
): CustomerMergeMessage {
  return customerMergeMessageSchema.parse(value);
}

export function parsePriceListCreateMessage(
  value: unknown,
): PriceListCreateMessage {
  return priceListCreateMessageSchema.parse(value);
}

export function parsePriceListUpdateMessage(
  value: unknown,
): PriceListUpdateMessage {
  return priceListUpdateMessageSchema.parse(value);
}

export function parsePriceListGetMessage(
  value: unknown,
): PriceListGetMessage {
  return priceListGetMessageSchema.parse(value);
}

export function parsePriceListsListMessage(
  value: unknown,
): PriceListsListMessage {
  return priceListsListMessageSchema.parse(value);
}

export function parsePriceListItemUpsertMessage(
  value: unknown,
): PriceListItemUpsertMessage {
  return priceListItemUpsertMessageSchema.parse(value);
}

export function parsePriceListItemRemoveMessage(
  value: unknown,
): PriceListItemRemoveMessage {
  return priceListItemRemoveMessageSchema.parse(value);
}

/* ─── orders ──────────────────────────────────────────────────────────────── */

/**
 * An `Idempotency-Key` (03-common-tables.md): the row is `VARCHAR(100)`.
 * Writes that create or transition a document carry it so a retried request
 * replays the first answer instead of creating a second document.
 */
const idempotencyKeySchema = z.string().trim().min(8).max(100);

export const orderStatusSchema = z.enum([
  'DRAFT',
  'REQUESTED',
  'CONFIRMED',
  'PARTIALLY_INVOICED',
  'INVOICED',
  'CANCELLED',
  'REJECTED',
]);
export type ContractOrderStatus = z.infer<typeof orderStatusSchema>;

export const orderSourceSchema = z.enum(['STAFF', 'CUSTOMER_APP']);
export type ContractOrderSource = z.infer<typeof orderSourceSchema>;

/** A state transition an order can undergo, from an allowed state. */
export const orderActionSchema = z.enum(['confirm', 'cancel', 'reject']);
export type ContractOrderAction = z.infer<typeof orderActionSchema>;

/**
 * The ORDER STATE MATRIX: which transitions each audience may perform, from
 * which status. It is the single source of truth behind the routes
 * (`/v1/orders/:id/{confirm,cancel,reject}` for staff, and
 * `/v1/me/orders/:id/cancel` for the customer app) and it is served to the
 * client in `GET /v1/config` as `orderStates`, so the app renders exactly the
 * buttons the backend would accept instead of hardcoding a copy that drifts.
 *
 * A status absent from an audience's list is a refused transition: the route
 * answers `409` with the operation's own code (`not_confirmable`,
 * `not_cancellable`, `not_rejectable`), never a silent no-op. A customer order
 * is created `REQUESTED` (never `DRAFT`), so `DRAFT` has no customer action.
 */
export interface OrderStateRule {
  readonly customer: readonly ContractOrderAction[];
  readonly staff: readonly ContractOrderAction[];
}

export const ORDER_STATE_MATRIX = {
  DRAFT: { customer: [], staff: ['confirm', 'cancel'] },
  REQUESTED: { customer: ['cancel'], staff: ['confirm', 'cancel', 'reject'] },
  CONFIRMED: { customer: ['cancel'], staff: ['cancel'] },
  PARTIALLY_INVOICED: { customer: [], staff: [] },
  INVOICED: { customer: [], staff: [] },
  CANCELLED: { customer: [], staff: [] },
  REJECTED: { customer: [], staff: [] },
} as const satisfies Record<ContractOrderStatus, OrderStateRule>;

export const orderSyncStatusSchema = z.enum([
  'NOT_REQUIRED',
  'PENDING',
  'APPLIED',
  'FAILED',
]);
export type ContractOrderSyncStatus = z.infer<
  typeof orderSyncStatusSchema
>;

export const deliveryMethodSchema = z.enum(['PICKUP', 'DELIVERY']);
export type ContractDeliveryMethod = z.infer<typeof deliveryMethodSchema>;

/**
 * A calendar day (02-conventions.md: business dates travel as `YYYY-MM-DD`).
 * `z.iso.date()` checks the day EXISTS — a shape-only regex would let
 * `2026-02-31` through, and `new Date('2026-02-31T00:00:00Z')` silently
 * becomes 3 March, filing the order under a day nobody chose.
 */
const businessDateSchema = z.iso.date();

/** dec(18,6) on the wire: exchange rates, strictly positive. */
const fxRateSchema = z
  .string()
  .trim()
  .regex(/^\d{1,12}(\.\d{1,6})?$/, 'must be a rate with at most six decimals')
  .refine((value) => Number(value) > 0, 'must be greater than zero');

/**
 * One order line. `unitPrice` is the manual price: the gateway checks
 * `sales:override-price` before sending it, and the service otherwise prices
 * the line from the customer's list (or the default one).
 */
export const orderLineInputSchema = z
  .object({
    itemId: z.uuid(),
    quantity: quantitySchema,
    unitPrice: priceSchema.optional(),
    discountAmount: amountSchema.optional(),
  })
  .strict();

export type OrderLineInput = z.infer<typeof orderLineInputSchema>;

export const orderLineSnapshotSchema = z
  .object({
    lineId: z.uuid(),
    lineNo: z.int().min(1),
    itemId: z.uuid(),
    itemSku: z.string().min(1).max(40),
    itemName: z.string().min(1).max(160),
    unitCode: z.string().min(1).max(10),
    quantity: z.string(),
    unitPrice: z.string(),
    discountAmount: z.string(),
    lineTotal: z.string(),
    invoicedQty: z.string(),
  })
  .strict();

export type OrderLineSnapshot = z.infer<typeof orderLineSnapshotSchema>;

export const orderSnapshotSchema = z
  .object({
    orderId: z.uuid(),
    orderNo: z.string().min(1).max(30),
    customerId: z.uuid(),
    /** Display snapshot of the buyer, so staff never see only an id or email. */
    customerName: z.string().max(160).nullable().optional(),
    customerCode: z.string().max(20).nullable().optional(),
    customerEmail: z.string().max(254).nullable().optional(),
    status: orderStatusSchema,
    source: orderSourceSchema,
    reservationStatus: orderSyncStatusSchema,
    currency: z.string().length(3),
    fxRate: z.string(),
    orderDate: z.string(),
    requestedDeliveryDate: z.string().nullable(),
    deliveryMethod: deliveryMethodSchema,
    deliveryAddress: z.string().nullable(),
    deliveryContactName: z.string().max(120).nullable(),
    deliveryContactPhone: z.string().max(20).nullable(),
    deliveryFee: z.string(),
    subtotal: z.string(),
    discountAmount: z.string(),
    taxAmount: z.string(),
    total: z.string(),
    totalBase: z.string(),
    customerNote: z.string().nullable(),
    internalNote: z.string().nullable(),
    rejectReason: z.string().nullable(),
    version: z.int().min(1),
    lines: z.array(orderLineSnapshotSchema),
  })
  .strict();

export type OrderSnapshot = z.infer<typeof orderSnapshotSchema>;

export const orderCreateMessageSchema = z
  .object({
    actor: actorField,
    /** A CUSTOMER_APP order starts REQUESTED; a staff one starts DRAFT. */
    source: orderSourceSchema,
    customerId: z.uuid(),
    currency: salesCurrencySchema,
    /** Required (and > 0) when the currency is not the base one. */
    fxRate: fxRateSchema.optional(),
    /**
     * Internal, gateway-injected: the current official rate (BASE per one
     * SECONDARY unit) used to convert price-list tiers between the two
     * configured currencies. Never accepted from an HTTP client; the document
     * `fxRate` above remains the rate the document itself is accounted at.
     */
    conversionRate: fxRateSchema.optional(),
    /** Defaults to today (UTC) — the gateway sends the factory day. */
    orderDate: businessDateSchema.optional(),
    requestedDeliveryDate: businessDateSchema.optional(),
    deliveryMethod: deliveryMethodSchema,
    deliveryAddress: z.string().trim().max(4_000).optional(),
    deliveryContactName: z.string().trim().min(1).max(120).optional(),
    deliveryContactPhone: z.string().trim().min(6).max(20).optional(),
    deliveryFee: amountSchema.optional(),
    discountAmount: amountSchema.optional(),
    taxAmount: amountSchema.optional(),
    customerNote: z.string().trim().max(4_000).optional(),
    internalNote: z.string().trim().max(4_000).optional(),
    idempotencyKey: idempotencyKeySchema.optional(),
    lines: z.array(orderLineInputSchema).min(1).max(100),
  })
  .strict();

export type OrderCreateMessage = z.infer<typeof orderCreateMessageSchema>;

export const orderCreateResponseSchema = z.union([
  z.object({ ok: z.literal(true), order: orderSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'unknown_customer',
        'customer_inactive',
        'unknown_item',
        'archived_item',
        'unsupported_currency',
        'missing_fx_rate',
        'no_price',
        'invalid_line',
        'key_conflict',
        'request_in_progress',
      ]),
    })
    .strict(),
]);

export type OrderCreateResponse = z.infer<typeof orderCreateResponseSchema>;

/** When `customerId` is present it is a hard scope: a foreign order is
 * `not_found`, never another customer's document (the gateway sets it from
 * the session for a CUSTOMER caller, M4.11). */
export const orderGetMessageSchema = z
  .object({ orderId: z.uuid(), customerId: z.uuid().optional() })
  .strict();

export type OrderGetMessage = z.infer<typeof orderGetMessageSchema>;

export const orderGetResponseSchema = z.union([
  z.object({ ok: z.literal(true), order: orderSnapshotSchema }).strict(),
  z.object({ ok: z.literal(false), reason: z.literal('not_found') }).strict(),
]);

export type OrderGetResponse = z.infer<typeof orderGetResponseSchema>;

export const ordersListMessageSchema = z
  .object({
    customerId: z.uuid().optional(),
    status: orderStatusSchema.optional(),
    source: orderSourceSchema.optional(),
    /** Matches the order number, the customer note, or the buyer (name, code, phone, email). */
    search: z.string().trim().min(1).max(120).optional(),
    limit: z.int().min(1).max(200).default(50),
    offset: z.int().min(0).default(0),
  })
  .strict();

export type OrdersListMessage = z.infer<typeof ordersListMessageSchema>;

export const ordersListResponseSchema = z
  .object({
    ok: z.literal(true),
    orders: z.array(orderSnapshotSchema),
    total: z.int().min(0),
    limit: z.int().min(1),
    offset: z.int().min(0),
  })
  .strict();

export type OrdersListResponse = z.infer<typeof ordersListResponseSchema>;

export const orderConfirmMessageSchema = z
  .object({
    actor: actorField,
    orderId: z.uuid(),
    idempotencyKey: idempotencyKeySchema.optional(),
  })
  .strict();

export type OrderConfirmMessage = z.infer<typeof orderConfirmMessageSchema>;

export const orderConfirmResponseSchema = z.union([
  z.object({ ok: z.literal(true), order: orderSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'not_found',
        'not_confirmable',
        'customer_inactive',
        'empty_order',
        'key_conflict',
        'request_in_progress',
      ]),
    })
    .strict(),
]);

export type OrderConfirmResponse = z.infer<typeof orderConfirmResponseSchema>;

export const orderCancelMessageSchema = z
  .object({
    actor: actorField,
    orderId: z.uuid(),
    /** A hard scope for the customer app: a foreign order is `not_found`. */
    customerId: z.uuid().optional(),
    reason: z.string().trim().min(1).max(500).optional(),
    idempotencyKey: idempotencyKeySchema.optional(),
  })
  .strict();

export type OrderCancelMessage = z.infer<typeof orderCancelMessageSchema>;

export const orderCancelResponseSchema = z.union([
  z.object({ ok: z.literal(true), order: orderSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'not_found',
        'not_cancellable',
        'key_conflict',
        'request_in_progress',
      ]),
    })
    .strict(),
]);

export type OrderCancelResponse = z.infer<typeof orderCancelResponseSchema>;

export const orderRejectMessageSchema = z
  .object({
    actor: actorField,
    orderId: z.uuid(),
    reason: z.string().trim().min(1).max(500),
    idempotencyKey: idempotencyKeySchema.optional(),
  })
  .strict();

export type OrderRejectMessage = z.infer<typeof orderRejectMessageSchema>;

export const orderRejectResponseSchema = z.union([
  z.object({ ok: z.literal(true), order: orderSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'not_found',
        'not_rejectable',
        'key_conflict',
        'request_in_progress',
      ]),
    })
    .strict(),
]);

export type OrderRejectResponse = z.infer<typeof orderRejectResponseSchema>;

export function parseOrderCreateMessage(value: unknown): OrderCreateMessage {
  return orderCreateMessageSchema.parse(value);
}

export function parseOrderGetMessage(value: unknown): OrderGetMessage {
  return orderGetMessageSchema.parse(value);
}

export function parseOrdersListMessage(value: unknown): OrdersListMessage {
  return ordersListMessageSchema.parse(value);
}

export function parseOrderConfirmMessage(value: unknown): OrderConfirmMessage {
  return orderConfirmMessageSchema.parse(value);
}

export function parseOrderCancelMessage(value: unknown): OrderCancelMessage {
  return orderCancelMessageSchema.parse(value);
}

export function parseOrderRejectMessage(value: unknown): OrderRejectMessage {
  return orderRejectMessageSchema.parse(value);
}

/** ---------------------------------------------------------------------
 * Invoices (M4.6, docs/design/08-sales.md `invoices`, rules 1 and 2).
 * ------------------------------------------------------------------- */

export const invoiceStatusSchema = z.enum([
  'DRAFT',
  'CONFIRMING',
  'CONFIRMED',
  'REJECTED',
  'CANCELLED',
]);
export type ContractInvoiceStatus = z.infer<typeof invoiceStatusSchema>;

/** The cached `paymentStatus` of an invoice (M4.8 keeps it in step). */
export const invoicePaymentStatusSchema = z.enum(['UNPAID', 'PARTIAL', 'PAID']);
export type ContractInvoicePaymentStatus = z.infer<
  typeof invoicePaymentStatusSchema
>;

export const invoiceDeliveryStatusSchema = z.enum([
  'NOT_REQUIRED',
  'PENDING',
  'DELIVERED',
]);
export type ContractInvoiceDeliveryStatus = z.infer<
  typeof invoiceDeliveryStatusSchema
>;

export const invoiceLineSnapshotSchema = z
  .object({
    lineId: z.uuid(),
    orderLineId: z.uuid().nullable(),
    lineNo: z.int().min(1),
    itemId: z.uuid(),
    itemSku: z.string().min(1).max(40),
    itemName: z.string().min(1).max(160),
    unitCode: z.string().min(1).max(10),
    quantity: z.string(),
    unitPrice: z.string(),
    discountAmount: z.string(),
    lineTotal: z.string(),
    unitCostBase: z.string().nullable(),
    returnedQty: z.string(),
  })
  .strict();

export type InvoiceLineSnapshot = z.infer<typeof invoiceLineSnapshotSchema>;

export const invoiceSnapshotSchema = z
  .object({
    invoiceId: z.uuid(),
    invoiceNo: z.string().min(1).max(30),
    orderId: z.uuid().nullable(),
    customerId: z.uuid(),
    customerName: z.string().min(1).max(160),
    customerPhone: z.string().nullable(),
    status: invoiceStatusSchema,
    paymentStatus: invoicePaymentStatusSchema,
    deliveryStatus: invoiceDeliveryStatusSchema,
    stockError: z.string().nullable(),
    currency: z.string().length(3),
    fxRate: z.string(),
    invoiceDate: z.string(),
    dueDate: z.string().nullable(),
    deliveryMethod: deliveryMethodSchema,
    deliveryAddress: z.string().nullable(),
    deliveryFee: z.string(),
    deliveredAt: z.string().nullable(),
    subtotal: z.string(),
    discountAmount: z.string(),
    taxAmount: z.string(),
    total: z.string(),
    totalBase: z.string(),
    cogsBase: z.string().nullable(),
    paidAmount: z.string(),
    note: z.string().nullable(),
    version: z.int().min(1),
    lines: z.array(invoiceLineSnapshotSchema),
  })
  .strict();

export type InvoiceSnapshot = z.infer<typeof invoiceSnapshotSchema>;

/**
 * An invoice is either **direct** (`customerId` + `lines`, priced exactly like
 * an order line) or **from an order** (`orderId`, whose remaining lines are
 * copied with their prices and snapshots). `customerName`/`customerPhone` are
 * the per-sale snapshot of a WALK_IN customer; for everyone else the stored
 * customer record wins.
 */
export const invoiceCreateMessageSchema = z
  .object({
    actor: actorField,
    permissions: permissionsField,
    orderId: z.uuid().optional(),
    customerId: z.uuid().optional(),
    customerName: z.string().trim().min(1).max(160).optional(),
    customerPhone: z.string().trim().min(6).max(20).optional(),
    currency: salesCurrencySchema.optional(),
    fxRate: fxRateSchema.optional(),
    /**
     * Internal, gateway-injected: the current official rate (BASE per one
     * SECONDARY unit) used to convert price-list tiers between the two
     * configured currencies. Never accepted from an HTTP client.
     */
    conversionRate: fxRateSchema.optional(),
    /** Defaults to the factory calendar day (FACTORY_TIMEZONE). */
    invoiceDate: businessDateSchema.optional(),
    /** Defaults to the customer's payment terms, when it has any. */
    dueDate: businessDateSchema.optional(),
    deliveryMethod: deliveryMethodSchema.optional(),
    deliveryAddress: z.string().trim().max(4_000).optional(),
    deliveryFee: amountSchema.optional(),
    discountAmount: amountSchema.optional(),
    taxAmount: amountSchema.optional(),
    note: z.string().trim().max(4_000).optional(),
    lines: z.array(orderLineInputSchema).min(1).max(100).optional(),
  })
  .strict();

export type InvoiceCreateMessage = z.infer<typeof invoiceCreateMessageSchema>;

export const invoiceCreateResponseSchema = z.union([
  z.object({ ok: z.literal(true), invoice: invoiceSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'unknown_customer',
        'customer_inactive',
        'unknown_order',
        'order_not_invoiceable',
        'customer_mismatch',
        'currency_mismatch',
        'empty_invoice',
        'lines_not_allowed',
        'nothing_to_invoice',
        'unsupported_currency',
        'missing_fx_rate',
        'unknown_item',
        'archived_item',
        'no_price',
        'invalid_line',
      ]),
    })
    .strict(),
]);

export type InvoiceCreateResponse = z.infer<typeof invoiceCreateResponseSchema>;

/** `customerId` is the same hard scope as on an order (M4.4). */
export const invoiceGetMessageSchema = z
  .object({
    invoiceId: z.uuid(),
    customerId: z.uuid().optional(),
    permissions: permissionsField,
  })
  .strict();

export type InvoiceGetMessage = z.infer<typeof invoiceGetMessageSchema>;

export const invoiceGetResponseSchema = z.union([
  z.object({ ok: z.literal(true), invoice: invoiceSnapshotSchema }).strict(),
  z.object({ ok: z.literal(false), reason: z.literal('not_found') }).strict(),
]);

export type InvoiceGetResponse = z.infer<typeof invoiceGetResponseSchema>;

export const invoicesListMessageSchema = z
  .object({
    permissions: permissionsField,
    customerId: z.uuid().optional(),
    orderId: z.uuid().optional(),
    status: invoiceStatusSchema.optional(),
    paymentStatus: invoicePaymentStatusSchema.optional(),
    /** Matches the invoice number or the customer-name snapshot. */
    search: z.string().trim().min(1).max(120).optional(),
    limit: z.int().min(1).max(200).default(50),
    offset: z.int().min(0).default(0),
  })
  .strict();

export type InvoicesListMessage = z.infer<typeof invoicesListMessageSchema>;

export const invoicesListResponseSchema = z
  .object({
    ok: z.literal(true),
    invoices: z.array(invoiceSnapshotSchema),
    total: z.int().min(0),
    limit: z.int().min(1),
    offset: z.int().min(0),
  })
  .strict();

export type InvoicesListResponse = z.infer<typeof invoicesListResponseSchema>;

/**
 * Confirmation of an invoice (flow 1). `overrideCredit` is the gateway's
 * `sales:override-credit` decision, carried to the service that measures the
 * exposure; `expectedVersion` is the optimistic check the UI may send.
 */
export const invoiceConfirmMessageSchema = z
  .object({
    actor: actorField,
    permissions: permissionsField,
    invoiceId: z.uuid(),
    idempotencyKey: idempotencyKeySchema,
    overrideCredit: z.boolean().optional(),
    expectedVersion: z.int().min(1).optional(),
  })
  .strict();

export type InvoiceConfirmMessage = z.infer<typeof invoiceConfirmMessageSchema>;

export const invoiceConfirmResponseSchema = z.union([
  z.object({ ok: z.literal(true), invoice: invoiceSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.literal('credit_limit_exceeded'),
      /** The customer's exposure before this invoice, in base currency. */
      exposureBase: z.string(),
      creditLimitBase: z.string(),
      /** This invoice's `totalBase` — what pushed the exposure over. */
      invoiceBase: z.string(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'not_found',
        'not_draft',
        'customer_inactive',
        'empty_invoice',
        'order_not_confirmed',
        'over_invoiced',
        'version_conflict',
        'key_conflict',
        'request_in_progress',
        'unsupported_currency',
      ]),
    })
    .strict(),
]);

export type InvoiceConfirmResponse = z.infer<
  typeof invoiceConfirmResponseSchema
>;

export function parseInvoiceCreateMessage(value: unknown): InvoiceCreateMessage {
  return invoiceCreateMessageSchema.parse(value);
}

export function parseInvoiceGetMessage(value: unknown): InvoiceGetMessage {
  return invoiceGetMessageSchema.parse(value);
}

export function parseInvoicesListMessage(
  value: unknown,
): InvoicesListMessage {
  return invoicesListMessageSchema.parse(value);
}

export function parseInvoiceConfirmMessage(
  value: unknown,
): InvoiceConfirmMessage {
  return invoiceConfirmMessageSchema.parse(value);
}

export const invoiceMonitorMessageSchema = z
  .object({
    /** How long an invoice may sit in CONFIRMING before it is republished. */
    olderThanMinutes: z.int().min(1).max(1_440).default(15),
    limit: z.int().min(1).max(200).default(50),
  })
  .strict();

export type InvoiceMonitorMessage = z.infer<typeof invoiceMonitorMessageSchema>;

export const invoiceMonitorResponseSchema = z
  .object({
    ok: z.literal(true),
    /** Invoices that were stuck and due for a republish. */
    examined: z.int().min(0),
    republished: z
      .array(
        z
          .object({
            invoiceId: z.uuid(),
            invoiceNo: z.string().min(1).max(30),
          })
          .strict(),
      )
      .max(200),
  })
  .strict();

export type InvoiceMonitorResponse = z.infer<
  typeof invoiceMonitorResponseSchema
>;

export function parseInvoiceMonitorMessage(
  value: unknown,
): InvoiceMonitorMessage {
  return invoiceMonitorMessageSchema.parse(value);
}

/** ---------------------------------------------------------------------
 * Payments and allocation (M4.8, docs/design/08-sales.md `payments`,
 * `payment_allocations`, rules 2 and 3).
 * ------------------------------------------------------------------- */


/** A manual allocation: one invoice, one amount in the settle currency. */
export const paymentAllocationInputSchema = z
  .object({
    invoiceId: z.uuid(),
    amount: amountSchema.refine(
      (value) => Number(value) > 0,
      'an allocation must be greater than zero',
    ),
  })
  .strict();

export type PaymentAllocationInput = z.infer<
  typeof paymentAllocationInputSchema
>;

export const paymentAllocationSnapshotSchema = z
  .object({
    allocationId: z.uuid(),
    invoiceId: z.uuid(),
    invoiceNo: z.string().min(1).max(30),
    amount: z.string(),
  })
  .strict();

export type PaymentAllocationSnapshot = z.infer<
  typeof paymentAllocationSnapshotSchema
>;

export const salesPaymentSnapshotSchema = z
  .object({
    paymentId: z.uuid(),
    receiptNo: z.string().min(1).max(30),
    customerId: z.uuid(),
    status: paymentDocStatusSchema,
    paymentDate: businessDateSchema,
    tenderCurrency: z.string().length(3),
    tenderAmount: z.string(),
    /** BASE units per tender unit. */
    fxRate: z.string(),
    baseAmount: z.string(),
    settleCurrency: z.string().length(3),
    settleAmount: z.string(),
    method: paymentMethodSchema,
    accountId: z.uuid().nullable(),
    reference: z.string().nullable(),
    note: z.string().nullable(),
    receivedBy: z.uuid(),
    /** The part of `settleAmount` that settled no invoice: a customer credit. */
    unallocated: z.string(),
    voidedAt: z.string().nullable(),
    voidedBy: z.uuid().nullable(),
    voidReason: z.string().nullable(),
    allocations: z.array(paymentAllocationSnapshotSchema),
  })
  .strict();

export type SalesPaymentSnapshot = z.infer<typeof salesPaymentSnapshotSchema>;

/**
 * A receipt with two sides (02-conventions.md §3): the tender — what was
 * handed over, in its own currency and with its own rate to BASE — and the
 * settle side, the debt it settles. Allocations only ever touch invoices in
 * the settle currency; what no invoice absorbs stays a customer credit
 * (08-sales.md rule 3).
 */
export const salesPaymentCreateMessageSchema = z
  .object({
    actor: actorField,
    customerId: z.uuid(),
    /** Defaults to the factory calendar day (FACTORY_TIMEZONE). */
    paymentDate: businessDateSchema.optional(),
    tenderCurrency: salesCurrencySchema,
    tenderAmount: amountSchema.refine(
      (value) => Number(value) > 0,
      'the tender must be greater than zero',
    ),
    /** BASE units per tender unit; 1 (and only 1) when the tender is BASE. */
    fxRate: fxRateSchema.optional(),
    settleCurrency: salesCurrencySchema,
    /** Defaults to the tender amount when both currencies are equal. */
    settleAmount: amountSchema
      .refine((value) => Number(value) > 0, 'the settle amount must be positive')
      .optional(),
    method: paymentMethodSchema,
    accountId: z.uuid().optional(),
    reference: z.string().trim().max(80).optional(),
    note: z.string().trim().max(4_000).optional(),
    /** Manual allocation; omitted = oldest due first (08-sales.md rule 3). */
    allocations: z.array(paymentAllocationInputSchema).min(1).max(200).optional(),
    idempotencyKey: idempotencyKeySchema.optional(),
  })
  .strict();

export type SalesPaymentCreateMessage = z.infer<
  typeof salesPaymentCreateMessageSchema
>;

export const salesPaymentCreateResponseSchema = z.union([
  z
    .object({ ok: z.literal(true), payment: salesPaymentSnapshotSchema })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'customer_not_found',
        'customer_inactive',
        'invalid_currency',
        'invalid_amount',
        'invalid_fx_rate',
        'invalid_allocation',
        'allocation_exceeds_outstanding',
        'allocation_exceeds_payment',
        'key_conflict',
        'request_in_progress',
      ]),
    })
    .strict(),
]);

export type SalesPaymentCreateResponse = z.infer<
  typeof salesPaymentCreateResponseSchema
>;

export const salesPaymentVoidMessageSchema = z
  .object({
    actor: actorField,
    paymentId: z.uuid(),
    reason: z.string().trim().min(1).max(2_000).optional(),
    idempotencyKey: idempotencyKeySchema.optional(),
  })
  .strict();

export type SalesPaymentVoidMessage = z.infer<
  typeof salesPaymentVoidMessageSchema
>;

export const salesPaymentVoidResponseSchema = z.union([
  z
    .object({ ok: z.literal(true), payment: salesPaymentSnapshotSchema })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      // `already_voided` is the payment's state; `key_conflict` and
      // `request_in_progress` are the Idempotency-Key's own states and are
      // reported as such rather than folded into the payment's.
      reason: z.enum([
        'not_found',
        'already_voided',
        'key_conflict',
        'request_in_progress',
      ]),
    })
    .strict(),
]);

export type SalesPaymentVoidResponse = z.infer<
  typeof salesPaymentVoidResponseSchema
>;

export const salesPaymentGetMessageSchema = z
  .object({ paymentId: z.uuid(), customerId: z.uuid().optional() })
  .strict();

export type SalesPaymentGetMessage = z.infer<
  typeof salesPaymentGetMessageSchema
>;

export const salesPaymentGetResponseSchema = z.union([
  z
    .object({ ok: z.literal(true), payment: salesPaymentSnapshotSchema })
    .strict(),
  z.object({ ok: z.literal(false), reason: z.literal('not_found') }).strict(),
]);

export type SalesPaymentGetResponse = z.infer<
  typeof salesPaymentGetResponseSchema
>;

export const salesPaymentsListMessageSchema = z
  .object({
    customerId: z.uuid().optional(),
    status: paymentDocStatusSchema.optional(),
    from: businessDateSchema.optional(),
    to: businessDateSchema.optional(),
    limit: z.int().min(1).max(100).default(20),
    offset: z.int().min(0).default(0),
  })
  .strict();

export type SalesPaymentsListMessage = z.infer<
  typeof salesPaymentsListMessageSchema
>;

export const salesPaymentsListResponseSchema = z
  .object({
    ok: z.literal(true),
    payments: z.array(salesPaymentSnapshotSchema),
    total: z.int().min(0),
    limit: z.int().min(1).max(100),
    offset: z.int().min(0),
  })
  .strict();

export type SalesPaymentsListResponse = z.infer<
  typeof salesPaymentsListResponseSchema
>;

export function parseSalesPaymentCreateMessage(
  value: unknown,
): SalesPaymentCreateMessage {
  return salesPaymentCreateMessageSchema.parse(value);
}

export function parseSalesPaymentVoidMessage(
  value: unknown,
): SalesPaymentVoidMessage {
  return salesPaymentVoidMessageSchema.parse(value);
}

export function parseSalesPaymentGetMessage(
  value: unknown,
): SalesPaymentGetMessage {
  return salesPaymentGetMessageSchema.parse(value);
}

export function parseSalesPaymentsListMessage(
  value: unknown,
): SalesPaymentsListMessage {
  return salesPaymentsListMessageSchema.parse(value);
}

/**
 * The counter sale of 08-sales.md rule 2: one request with one
 * Idempotency-Key writes the invoice (priced like any direct invoice), submits
 * it to inventory and records a payment that settles it in full. The invoice
 * is `CONFIRMING` when the payment is allocated — confirmation already moved
 * its `invoicedQty` and counts it as exposure (ADR-045), so the debt exists;
 * a rejection releases the allocation back to customer credit (ADR-048).
 */
export const cashSaleCreateMessageSchema = z
  .object({
    actor: actorField,
    permissions: permissionsField,
    customerId: z.uuid(),
    customerName: z.string().trim().min(1).max(160).optional(),
    customerPhone: z.string().trim().min(6).max(20).optional(),
    currency: salesCurrencySchema,
    fxRate: fxRateSchema.optional(),
    /**
     * Internal, gateway-injected: the current official rate (BASE per one
     * SECONDARY unit) used to convert price-list tiers between the two
     * configured currencies. Never accepted from an HTTP client.
     */
    conversionRate: fxRateSchema.optional(),
    /** Defaults to the factory calendar day (FACTORY_TIMEZONE). */
    invoiceDate: businessDateSchema.optional(),
    dueDate: businessDateSchema.optional(),
    note: z.string().trim().max(4_000).optional(),
    lines: z.array(orderLineInputSchema).min(1).max(100),
    tenderCurrency: salesCurrencySchema,
    tenderAmount: amountSchema.refine(
      (value) => Number(value) > 0,
      'the tender must be greater than zero',
    ),
    /** BASE units per tender unit, when the tender is not the base currency. */
    tenderFxRate: fxRateSchema.optional(),
    method: paymentMethodSchema.default('CASH'),
    accountId: z.uuid().optional(),
    reference: z.string().trim().max(80).optional(),
    paymentNote: z.string().trim().max(4_000).optional(),
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export type CashSaleCreateMessage = z.infer<typeof cashSaleCreateMessageSchema>;

export const cashSaleCreateResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      invoice: invoiceSnapshotSchema,
      payment: salesPaymentSnapshotSchema,
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'unknown_customer',
        'customer_not_found',
        'customer_inactive',
        'unknown_order',
        'order_not_invoiceable',
        'customer_mismatch',
        'currency_mismatch',
        'lines_not_allowed',
        'nothing_to_invoice',
        'unsupported_currency',
        'missing_fx_rate',
        'unknown_item',
        'archived_item',
        'no_price',
        'invalid_line',
        'empty_invoice',
        'credit_limit_exceeded',
        'not_found',
        'not_draft',
        'order_not_confirmed',
        'over_invoiced',
        'version_conflict',
        'invalid_currency',
        'invalid_amount',
        'invalid_fx_rate',
        'invalid_allocation',
        'allocation_exceeds_outstanding',
        'allocation_exceeds_payment',
        'key_conflict',
        'request_in_progress',
      ]),
      /** Set when the invoice was written before the failure: it is a draft. */
      invoiceId: z.uuid().optional(),
    })
    .strict(),
]);

export type CashSaleCreateResponse = z.infer<
  typeof cashSaleCreateResponseSchema
>;

export function parseCashSaleCreateMessage(
  value: unknown,
): CashSaleCreateMessage {
  return cashSaleCreateMessageSchema.parse(value);
}

/** ---------------------------------------------------------------------
 * Cancellation and returns (M4.9, docs/design/08-sales.md rules 4 and 5).
 * ------------------------------------------------------------------- */

/** `sales_returns.status` — the shared document lifecycle (02-conventions). */
export const salesReturnStatusSchema = z.enum([
  'DRAFT',
  'CONFIRMED',
  'CANCELLED',
]);
export type SalesReturnStatus = z.infer<typeof salesReturnStatusSchema>;

/** How far inventory has applied a return's `SALE_RETURN` movements. */
export const salesReturnInventoryStatusSchema = z.enum([
  'NOT_REQUIRED',
  'PENDING',
  'APPLIED',
  'FAILED',
]);
export type SalesReturnInventoryStatus = z.infer<
  typeof salesReturnInventoryStatusSchema
>;

/** `sales_return_lines.condition`; only RESTOCK goes back to stock. */
export const returnConditionSchema = z.enum(['RESTOCK', 'SCRAP']);
export type ReturnCondition = z.infer<typeof returnConditionSchema>;

/**
 * Cancelling a confirmed invoice (08-sales.md rule 4): refused while an active
 * allocation or any return exists, because both already hold a claim on the
 * document. The reversal and the event that restocks at the original cost
 * commit together with the status change.
 */
export const salesInvoiceCancelMessageSchema = z
  .object({
    actor: actorField,
    permissions: permissionsField,
    invoiceId: z.uuid(),
    reason: z.string().trim().max(4_000).optional(),
    expectedVersion: z.int().min(1).optional(),
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export type SalesInvoiceCancelMessage = z.infer<
  typeof salesInvoiceCancelMessageSchema
>;

export const salesInvoiceCancelResponseSchema = z.union([
  z.object({ ok: z.literal(true), invoice: invoiceSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'not_found',
        'not_confirmed',
        'payments_allocated',
        'returns_exist',
        'version_conflict',
        'key_conflict',
        'request_in_progress',
      ]),
    })
    .strict(),
]);

export type SalesInvoiceCancelResponse = z.infer<
  typeof salesInvoiceCancelResponseSchema
>;

export function parseSalesInvoiceCancelMessage(
  value: unknown,
): SalesInvoiceCancelMessage {
  return salesInvoiceCancelMessageSchema.parse(value);
}

/** One line of a return: the invoice line it gives back, how much, and what
 * happens to the goods (`RESTOCK` returns them to stock, `SCRAP` does not). */
export const salesReturnLineInputSchema = z
  .object({
    invoiceLineId: z.uuid(),
    quantity: amountSchema.refine(
      (value) => Number(value) > 0,
      'a returned quantity must be greater than zero',
    ),
    condition: returnConditionSchema,
  })
  .strict();

export type SalesReturnLineInput = z.infer<typeof salesReturnLineInputSchema>;

export const salesReturnLineSnapshotSchema = z
  .object({
    lineId: z.uuid(),
    invoiceLineId: z.uuid(),
    itemId: z.uuid(),
    itemSku: z.string().min(1).max(40),
    itemName: z.string().min(1).max(160),
    quantity: z.string(),
    unitPrice: z.string(),
    lineTotal: z.string(),
    condition: returnConditionSchema,
  })
  .strict();

export type SalesReturnLineSnapshot = z.infer<
  typeof salesReturnLineSnapshotSchema
>;

export const salesReturnSnapshotSchema = z
  .object({
    returnId: z.uuid(),
    /** RET-YYYY-NNNNNN. */
    returnNo: z.string().min(1).max(30),
    invoiceId: z.uuid(),
    customerId: z.uuid(),
    status: salesReturnStatusSchema,
    inventoryStatus: salesReturnInventoryStatusSchema,
    reason: z.string(),
    returnDate: z.string(),
    currency: z.string().length(3),
    fxRate: z.string(),
    total: z.string(),
    totalBase: z.string(),
    version: z.int().min(1),
    lines: z.array(salesReturnLineSnapshotSchema),
  })
  .strict();

export type SalesReturnSnapshot = z.infer<typeof salesReturnSnapshotSchema>;

export const salesReturnCreateMessageSchema = z
  .object({
    actor: actorField,
    invoiceId: z.uuid(),
    reason: z.string().trim().min(1).max(4_000),
    /** Defaults to the factory calendar day (FACTORY_TIMEZONE). */
    returnDate: businessDateSchema.optional(),
    lines: z.array(salesReturnLineInputSchema).min(1).max(100),
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export type SalesReturnCreateMessage = z.infer<
  typeof salesReturnCreateMessageSchema
>;

export const salesReturnCreateResponseSchema = z.union([
  z.object({ ok: z.literal(true), salesReturn: salesReturnSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'not_found',
        'invoice_not_confirmed',
        'empty_return',
        'unknown_line',
        'duplicate_line',
        'exceeds_sold_quantity',
        'missing_cost',
        'key_conflict',
        'request_in_progress',
      ]),
    })
    .strict(),
]);

export type SalesReturnCreateResponse = z.infer<
  typeof salesReturnCreateResponseSchema
>;

export function parseSalesReturnCreateMessage(
  value: unknown,
): SalesReturnCreateMessage {
  return salesReturnCreateMessageSchema.parse(value);
}

/** `customerId` is the same hard scope as on an invoice (M4.4): a return of
 * another customer is `not_found`, never a forbidden one. */
export const salesReturnGetMessageSchema = z
  .object({ returnId: z.uuid(), customerId: z.uuid().optional() })
  .strict();

export type SalesReturnGetMessage = z.infer<
  typeof salesReturnGetMessageSchema
>;

export const salesReturnGetResponseSchema = z.union([
  z.object({ ok: z.literal(true), salesReturn: salesReturnSnapshotSchema }).strict(),
  z.object({ ok: z.literal(false), reason: z.literal('not_found') }).strict(),
]);

export type SalesReturnGetResponse = z.infer<
  typeof salesReturnGetResponseSchema
>;

export const salesReturnsListMessageSchema = z
  .object({
    customerId: z.uuid().optional(),
    invoiceId: z.uuid().optional(),
    status: salesReturnStatusSchema.optional(),
    inventoryStatus: salesReturnInventoryStatusSchema.optional(),
    from: businessDateSchema.optional(),
    to: businessDateSchema.optional(),
    limit: z.int().min(1).max(100).default(50),
    offset: z.int().min(0).default(0),
  })
  .strict();

export type SalesReturnsListMessage = z.infer<
  typeof salesReturnsListMessageSchema
>;

export const salesReturnsListResponseSchema = z
  .object({
    ok: z.literal(true),
    returns: z.array(salesReturnSnapshotSchema),
    total: z.int().min(0),
    limit: z.int().min(1).max(100),
    offset: z.int().min(0),
  })
  .strict();

export type SalesReturnsListResponse = z.infer<
  typeof salesReturnsListResponseSchema
>;

export function parseSalesReturnGetMessage(
  value: unknown,
): SalesReturnGetMessage {
  return salesReturnGetMessageSchema.parse(value);
}

export function parseSalesReturnsListMessage(
  value: unknown,
): SalesReturnsListMessage {
  return salesReturnsListMessageSchema.parse(value);
}

/**
 * M4.9.1: republish the restock of a return whose inventory answer was a
 * rejection (`inventoryStatus = FAILED`). The move is safe to repeat: the
 * movement key is `SALES_RETURN:{returnId}:{lineId}:1`, so a second event
 * carrying the same document cannot move the goods twice.
 */
export const salesReturnRetryMessageSchema = z
  .object({ actor: actorField, returnId: z.uuid() })
  .strict();

export type SalesReturnRetryMessage = z.infer<
  typeof salesReturnRetryMessageSchema
>;

export const salesReturnRetryResponseSchema = z.union([
  z.object({ ok: z.literal(true), salesReturn: salesReturnSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      /** `not_failed`: nothing to retry — the return already applied, is still
       * pending, or needs no stock at all. */
      reason: z.enum(['not_found', 'not_failed', 'nothing_to_restock']),
    })
    .strict(),
]);

export type SalesReturnRetryResponse = z.infer<
  typeof salesReturnRetryResponseSchema
>;

export function parseSalesReturnRetryMessage(
  value: unknown,
): SalesReturnRetryMessage {
  return salesReturnRetryMessageSchema.parse(value);
}

/**
 * M4.9.3: the stuck-return monitor — the invoice monitor's pattern (M4.7.2)
 * applied to a restock whose answer never came. A return parked in `PENDING`
 * is not a refusal (`FAILED`, which the retry route handles): it is a lost
 * message, and the only safe cure is to ask again.
 */
export const salesReturnsMonitorMessageSchema = z
  .object({
    /** How long a return may sit in PENDING before it is republished. */
    olderThanMinutes: z.int().min(1).max(1_440).default(15),
    limit: z.int().min(1).max(200).default(50),
  })
  .strict();

export type SalesReturnsMonitorMessage = z.infer<
  typeof salesReturnsMonitorMessageSchema
>;

export const salesReturnsMonitorResponseSchema = z
  .object({
    ok: z.literal(true),
    /** The instant the window opened (now - olderThanMinutes): everything
     * that has not been republished since is due. */
    cutoff: z.iso.datetime({ offset: true }),
    /** Returns that were stuck and due for a republish. */
    examined: z.int().min(0),
    republished: z
      .array(
        z
          .object({
            returnId: z.uuid(),
            returnNo: z.string().min(1).max(30),
          })
          .strict(),
      )
      .max(200),
  })
  .strict();

export type SalesReturnsMonitorResponse = z.infer<
  typeof salesReturnsMonitorResponseSchema
>;

export function parseSalesReturnsMonitorMessage(
  value: unknown,
): SalesReturnsMonitorMessage {
  return salesReturnsMonitorMessageSchema.parse(value);
}

/** ---------------------------------------------------------------------
 * Statements, aging, exposure, opening balances and reconciliation (M4.10,
 * docs/design/08-sales.md `customer_ledger_entries`, flow 5 of 13-flows.md).
 * ------------------------------------------------------------------- */

export const SALES_CUSTOMERS_STATEMENT_RPC = 'sales.customers.statement';
export const SALES_CUSTOMERS_AGING_RPC = 'sales.customers.aging';
export const SALES_CUSTOMERS_EXPOSURE_RPC = 'sales.customers.exposure';
export const SALES_CUSTOMERS_OPENING_BALANCE_RPC =
  'sales.customers.opening-balance';
export const SALES_INVOICES_RECONCILE_RPC = 'sales.invoices.reconcile';

/** `customer_ledger_entries.entryType` (08-sales.md). */
export const salesPartyEntryTypeSchema = z.enum([
  'OPENING_BALANCE',
  'INVOICE',
  'INVOICE_CANCEL',
  'PAYMENT',
  'PAYMENT_VOID',
  'RETURN_CREDIT',
  'ADJUSTMENT',
  'WRITE_OFF',
]);
export type SalesPartyEntryType = z.infer<typeof salesPartyEntryTypeSchema>;

/** A signed dec(18,2): a credit sits on the negative side. */
const signedAmountSchema = z
  .string()
  .trim()
  .regex(
    /^-?\d{1,15}(\.\d{1,2})?$/,
    'must be a signed decimal with at most 2 fraction digits',
  );

export const salesStatementEntrySchema = z
  .object({
    entryId: z.uuid(),
    entryType: salesPartyEntryTypeSchema,
    amount: z.string(),
    fxRate: z.string(),
    baseAmount: z.string(),
    sourceType: z.string(),
    sourceId: z.uuid().nullable(),
    reversalOfId: z.uuid().nullable(),
    businessDate: businessDateSchema,
    occurredAt: z.string(),
    note: z.string().nullable(),
  })
  .strict();

export type SalesStatementEntry = z.infer<typeof salesStatementEntrySchema>;

/**
 * A statement is per currency — never a merged number — and it is the sum of
 * the ledger's `amount` (08-sales.md rule 7): the balance before `from`, the
 * entries inside the window and the balance after it, so
 * `opening + sum(entries) = closing` always holds. `CSV` returns the same
 * document rendered for a spreadsheet (`csv`), with a running balance column.
 */
export const salesStatementFormatSchema = z.enum(['JSON', 'CSV']);
export type SalesStatementFormat = z.infer<typeof salesStatementFormatSchema>;

/**
 * Keyset cursor for the statement: `businessDate|occurredAt|id`, base64url.
 * Opaque to the client by contract — it carries the sort key, so an entry
 * recorded between two pages cannot make a row appear twice or vanish.
 */
export function encodeStatementCursor(
  row: Pick<SalesStatementEntry, 'businessDate' | 'occurredAt' | 'entryId'>,
): string {
  return Buffer.from(
    `${row.businessDate}|${row.occurredAt}|${row.entryId}`,
    'utf8',
  ).toString('base64url');
}

/** The cursor's parts, or `null` when it is not one this contract issued. */
export function decodeStatementCursor(
  cursor: string,
): { businessDate: string; occurredAt: string; id: string } | null {
  let decoded: string;
  try {
    decoded = Buffer.from(cursor, 'base64url').toString('utf8');
  } catch {
    return null;
  }
  const parts = decoded.split('|');
  if (parts.length !== 3) return null;
  const [businessDate, occurredAt, id] = parts;
  if (businessDate === undefined || occurredAt === undefined || id === undefined) {
    return null;
  }
  if (!z.iso.date().safeParse(businessDate).success) return null;
  const occurred = new Date(occurredAt);
  if (Number.isNaN(occurred.getTime()) || occurred.toISOString() !== occurredAt) {
    return null;
  }
  if (!z.uuid().safeParse(id).success) return null;
  return { businessDate, occurredAt, id };
}

export const salesStatementMessageSchema = z
  .object({
    customerId: z.uuid(),
    currency: salesCurrencySchema,
    /** Inclusive window on `businessDate`; omitted = the whole history. */
    from: businessDateSchema.optional(),
    to: businessDateSchema.optional(),
    format: salesStatementFormatSchema.default('JSON'),
    /** Entries per page; defaults to 200 and is capped at 500. */
    limit: z.int().min(1).max(500).optional(),
    /** Opaque keyset cursor from `nextCursor`; omitted = the first page. */
    cursor: z.string().min(1).optional(),
  })
  .strict()
  .refine(
    (message) =>
      message.cursor === undefined || decodeStatementCursor(message.cursor) !== null,
    { message: '`cursor` is not a value this route issued', path: ['cursor'] },
  );

export type SalesStatementMessage = z.infer<typeof salesStatementMessageSchema>;

export const salesStatementResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      customerId: z.uuid(),
      customerName: z.string(),
      currency: z.string().length(3),
      /** Sum of `amount` before the first returned entry (before `from` on page 1). */
      openingBalance: z.string(),
      entries: z.array(salesStatementEntrySchema),
      /** openingBalance + the page's entries. */
      closingBalance: z.string(),
      format: salesStatementFormatSchema,
      /**
       * The document as CSV when `format` is CSV; null otherwise. The CSV
       * covers the remaining window from the page's opening and is produced in
       * bounded keyset batches.
       */
      csv: z.string().nullable(),
      /** Cursor for the next page, or null when this page is the last one. */
      nextCursor: z.string().nullable().optional(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['customer_not_found', 'invalid_currency']),
    })
    .strict(),
]);

export type SalesStatementResponse = z.infer<
  typeof salesStatementResponseSchema
>;

/** One invoice that still owes something, with how late it is. */
export const salesOpenInvoiceRowSchema = z
  .object({
    invoiceId: z.uuid(),
    invoiceNo: z.string(),
    customerId: z.uuid(),
    currency: z.string().length(3),
    invoiceDate: businessDateSchema,
    dueDate: businessDateSchema.nullable(),
    total: z.string(),
    paidAmount: z.string(),
    outstanding: z.string(),
    /** Days past the due date (the invoice date when undated); <= 0 = not due. */
    daysOverdue: z.number().int(),
    bucket: agingBucketSchema,
  })
  .strict();

export type SalesOpenInvoiceRow = z.infer<typeof salesOpenInvoiceRowSchema>;

export const salesAgingMessageSchema = z
  .object({
    customerId: z.uuid().optional(),
    currency: salesCurrencySchema.optional(),
    /** The day the aging is computed on; defaults to today. */
    asOf: businessDateSchema.optional(),
  })
  .strict();

export type SalesAgingMessage = z.infer<typeof salesAgingMessageSchema>;

export const salesAgingResponseSchema = z
  .object({
    ok: z.literal(true),
    asOf: businessDateSchema,
    rows: z.array(salesOpenInvoiceRowSchema),
    totals: z.array(
      z
        .object({ currency: z.string().length(3), outstanding: z.string() })
        .strict(),
    ),
    buckets: z.array(
      z.object({ bucket: agingBucketSchema, outstanding: z.string() }).strict(),
    ),
  })
  .strict();

export type SalesAgingResponse = z.infer<typeof salesAgingResponseSchema>;

/**
 * The current credit exposure of 08-sales.md rule 1, read from the ledger: a
 * customer's balances are per currency and converted to base with the rate the
 * caller passes (`fxRate`, BASE per secondary unit), so the report uses one
 * rate for every customer rather than each invoice's historical rate.
 */
export const salesExposureMessageSchema = z
  .object({
    customerId: z.uuid().optional(),
    /** Required when a secondary-currency balance exists. */
    fxRate: fxRateSchema.optional(),
  })
  .strict();

export type SalesExposureMessage = z.infer<typeof salesExposureMessageSchema>;

export const salesExposureCustomerSchema = z
  .object({
    customerId: z.uuid(),
    code: z.string(),
    name: z.string(),
    balances: z.array(
      z.object({ currency: z.string().length(3), amount: z.string() }).strict(),
    ),
    /** The balances in base: base currency + secondary x `fxRate`. */
    exposureBase: z.string(),
    /** null = no limit; 0 = cash only. */
    creditLimitBase: z.string().nullable(),
    /** `creditLimitBase - exposureBase`; null when there is no limit. */
    headroomBase: z.string().nullable(),
    overLimit: z.boolean(),
  })
  .strict();

export type SalesExposureCustomer = z.infer<
  typeof salesExposureCustomerSchema
>;

export const salesExposureResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      /** The rate used for the secondary currency; null when none was needed. */
      fxRate: z.string().nullable(),
      customers: z.array(salesExposureCustomerSchema),
      totalExposureBase: z.string(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'customer_not_found',
        'missing_fx_rate',
        'invalid_fx_rate',
      ]),
    })
    .strict(),
]);

export type SalesExposureResponse = z.infer<
  typeof salesExposureResponseSchema
>;

/**
 * The go-live opening balance (flow 5 of 13-flows.md): one `OPENING_BALANCE`
 * entry per (customer, currency), never a fake invoice. Entering it after the
 * ledger moved needs `allowNonEmpty` explicitly.
 */
export const salesOpeningBalanceMessageSchema = z
  .object({
    actor: actorField,
    customerId: z.uuid(),
    currency: salesCurrencySchema,
    /** Signed: positive = the customer owes us. */
    amount: signedAmountSchema.refine(
      (value) => Number(value) !== 0,
      'an opening balance cannot be zero',
    ),
    businessDate: businessDateSchema,
    /** BASE per unit of `currency`; pinned to 1 for the base currency. */
    fxRate: fxRateSchema.optional(),
    note: z.string().trim().max(4_000).optional(),
    /** Allow it even though the customer already has entries. */
    allowNonEmpty: z.boolean().optional(),
  })
  .strict();

export type SalesOpeningBalanceMessage = z.infer<
  typeof salesOpeningBalanceMessageSchema
>;

export const salesOpeningBalanceResponseSchema = z.union([
  z
    .object({ ok: z.literal(true), entry: salesStatementEntrySchema })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'customer_not_found',
        'invalid_currency',
        'invalid_fx_rate',
        'entries_exist',
        'already_opened',
      ]),
    })
    .strict(),
]);

export type SalesOpeningBalanceResponse = z.infer<
  typeof salesOpeningBalanceResponseSchema
>;

/** Repairs `paidAmount`/`paymentStatus` from the active allocations (rule 8). */
export const salesReconcileMessageSchema = z
  .object({ customerId: z.uuid().optional() })
  .strict();

export type SalesReconcileMessage = z.infer<
  typeof salesReconcileMessageSchema
>;

export const salesReconcileRepairSchema = z
  .object({
    invoiceId: z.uuid(),
    invoiceNo: z.string(),
    storedPaidAmount: z.string(),
    actualPaidAmount: z.string(),
    storedPaymentStatus: invoicePaymentStatusSchema,
    actualPaymentStatus: invoicePaymentStatusSchema,
  })
  .strict();

export type SalesReconcileRepair = z.infer<
  typeof salesReconcileRepairSchema
>;

export const salesReconcileResponseSchema = z
  .object({
    ok: z.literal(true),
    checked: z.int().min(0),
    repairs: z.array(salesReconcileRepairSchema),
  })
  .strict();

export type SalesReconcileResponse = z.infer<
  typeof salesReconcileResponseSchema
>;

export function parseSalesStatementMessage(
  value: unknown,
): SalesStatementMessage {
  return salesStatementMessageSchema.parse(value);
}

export function parseSalesAgingMessage(value: unknown): SalesAgingMessage {
  return salesAgingMessageSchema.parse(value);
}

export function parseSalesExposureMessage(
  value: unknown,
): SalesExposureMessage {
  return salesExposureMessageSchema.parse(value);
}

export function parseSalesOpeningBalanceMessage(
  value: unknown,
): SalesOpeningBalanceMessage {
  return salesOpeningBalanceMessageSchema.parse(value);
}

export function parseSalesReconcileMessage(
  value: unknown,
): SalesReconcileMessage {
  return salesReconcileMessageSchema.parse(value);
}

/** ---------------------------------------------------------------------
 * The customer app (M4.11): the account behind the token and its catalog.
 * ------------------------------------------------------------------- */

/**
 * The token's `sub` is the only input: `userId` is unique on a customer, so
 * one account answers one record, and an account with no record (a person
 * who registered but was never linked) is `not_found` — never somebody
 * else's customer.
 */
export const customerMeMessageSchema = z
  .object({
    userId: z.uuid(),
  })
  .strict();

export type CustomerMeMessage = z.infer<typeof customerMeMessageSchema>;

export const customerMeResponseSchema = z.union([
  z.object({ ok: z.literal(true), customer: customerSnapshotSchema }).strict(),
  z.object({ ok: z.literal(false), reason: z.literal('not_found') }).strict(),
]);

export type CustomerMeResponse = z.infer<typeof customerMeResponseSchema>;

/**
 * P0.8: the pre-flight check behind `DELETE /v1/me`. The account may go only
 * when the customer owes nothing in EVERY currency and has no order still
 * moving. The response names the blocker so the app can explain it; the
 * route's stable codes are `balance_not_zero` and `open_orders`.
 */
export const customerDeletionCheckMessageSchema = z.object({ userId: z.uuid() }).strict();

export type CustomerDeletionCheckMessage = z.infer<typeof customerDeletionCheckMessageSchema>;

export const customerDeletionBalanceSchema = z
  .object({
    currency: z.string().length(3),
    /** Signed ledger sum; positive = the customer owes. */
    amount: z.string(),
  })
  .strict();

export type CustomerDeletionBalance = z.infer<typeof customerDeletionBalanceSchema>;

export const customerDeletionCheckResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      /** `null` = the user has no customer record; the auth row still goes. */
      customerId: z.uuid().nullable(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['balance_not_zero', 'open_orders']),
      /** The non-zero currencies that block deletion (empty for open_orders). */
      balances: z.array(customerDeletionBalanceSchema),
      /** Orders in DRAFT/REQUESTED/CONFIRMED/PARTIALLY_INVOICED. */
      openOrders: z.int().min(0),
    })
    .strict(),
]);

export type CustomerDeletionCheckResponse = z.infer<typeof customerDeletionCheckResponseSchema>;

/** `sales.catalog.items`: the customer's price list, read back (M4.11). */
export const SALES_CATALOG_ITEMS_RPC = 'sales.catalog.items';

/** One tier of a list row: the price applies from `minQty` upwards. */
export const catalogItemTierSchema = z
  .object({
    minQty: z.string(),
    unitPrice: z.string(),
  })
  .strict();

export type CatalogItemTier = z.infer<typeof catalogItemTierSchema>;

export const catalogItemSchema = z
  .object({
    itemId: z.uuid(),
    itemSku: z.string().min(1).max(40),
    itemName: z.string().min(1).max(160),
    currency: z.string().length(3),
    /** The smallest tier's price — what one unit costs. */
    unitPrice: z.string(),
    /** Every tier of this item, smallest `minQty` first. */
    tiers: z.array(catalogItemTierSchema).min(1),
  })
  .strict();

export type CatalogItem = z.infer<typeof catalogItemSchema>;

/**
 * Availability is deliberately absent: stock lives in inventory, and the
 * gateway joins the two answers when it serves `/v1/me/catalog` (ADR-057).
 * Copying a balance into sales would be a second ledger, not a catalog.
 */
export const catalogItemsMessageSchema = z
  .object({
    customerId: z.uuid(),
    /**
     * Preferred currency; an item without a row in it is converted from the
     * other configured currency when the current rate is supplied, or falls
     * back to the deployment's base currency (or its first priced currency)
     * when no rate is known.
     */
    currency: salesCurrencySchema.optional(),
    /**
     * Internal, gateway-injected: the current official rate (BASE per one
     * SECONDARY unit) used to convert tiers between the two configured
     * currencies. Never accepted from an HTTP query.
     */
    conversionRate: fxRateSchema.optional(),
    /** Matches the SKU or the name. */
    search: z.string().trim().min(1).max(120).optional(),
    limit: z.int().min(1).max(200).default(100),
    offset: z.int().min(0).default(0),
  })
  .strict();

export type CatalogItemsMessage = z.infer<typeof catalogItemsMessageSchema>;

export const catalogItemsResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      customerId: z.uuid(),
      /** The list the prices came from (the customer's, or the default one). */
      priceListId: z.uuid().nullable(),
      priceListCode: z.string().nullable(),
      items: z.array(catalogItemSchema),
      total: z.int().min(0),
      limit: z.int().min(1).max(200),
      offset: z.int().min(0),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['customer_not_found', 'no_price_list']),
    })
    .strict(),
]);

export type CatalogItemsResponse = z.infer<typeof catalogItemsResponseSchema>;

export function parseCatalogItemsMessage(
  value: unknown,
): CatalogItemsMessage {
  return catalogItemsMessageSchema.parse(value);
}
