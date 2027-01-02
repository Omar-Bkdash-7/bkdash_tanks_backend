import { z } from 'zod';
import {
  catalogItemSchema,
  customerSnapshotSchema,
  orderCreateMessageSchema,
  orderStatusSchema,
  salesCurrencySchema,
} from '@bkdash/contracts';

/**
 * The HTTP boundary schemas of the customer app (M4.11, `/v1/me/*`).
 *
 * They live apart from the controller, like `identity.schemas.ts`, so the
 * controller reads as the route table and the validation shapes stay in one
 * place. Every schema is strict: an unknown query parameter or body field is
 * a 400 from the shared `ZodValidationPipe`, never a silent drop.
 */

export const orderIdSchema = z.uuid();

export const meCatalogQuerySchema = z
  .object({
    currency: salesCurrencySchema.optional(),
    search: z.string().trim().min(1).max(120).optional(),
    /** Only priced items in this inventory category. */
    categoryId: z.uuid().optional(),
    limit: z.coerce.number().int().min(1).max(200).default(100),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

export const meOrdersQuerySchema = z
  .object({
    status: orderStatusSchema.optional(),
    search: z.string().trim().min(1).max(120).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

/** The body of a customer cancellation: a reason is optional, nothing else. */
export const customerCancelBodySchema = z
  .object({ reason: z.string().trim().min(1).max(500).optional() })
  .strict();

/**
 * The profile the app reads once, right after login (P0.5): the verified
 * token claims, plus the sales customer linked to the token's user. It is the
 * ONE place a client learns who it is; `/v1/auth/me` stays the raw claims.
 */
export const meProfileResponseSchema = z
  .object({
    user: z
      .object({
        userId: z.uuid(),
        role: z.enum(['ADMIN', 'STAFF', 'CUSTOMER']),
        permissions: z.array(z.string()),
      })
      .strict(),
    /** `null` = no customer is linked yet; the `/me/*` routes answer 404. */
    customer: customerSnapshotSchema.nullable(),
    /**
     * Whether the sales record exists yet (P0.5). `PENDING` is the window
     * after registration, before the `auth.user.registered.v1` event has
     * created the customer row; `READY` means the row exists — its `status`
     * then says whether it is usable (see the `/me/*` state matrix).
     */
    provisioning: z.enum(['PENDING', 'READY']).optional(),
  })
  .strict();

/**
 * The catalog the gateway composes: sales' priced rows joined with
 * inventory's availability (ADR-057). The contract schema deliberately has no
 * availability, so the HTTP body needs its own documented shape or the
 * generated client cannot read the stock it was served for.
 */
const availabilitySchema = z
  .object({ onHand: z.string(), reserved: z.string(), available: z.string() })
  .strict();

// Both fields are emitted as null or a value; optional in the published
// schema so clients generated before item images keep validating old bodies.
const catalogItemImageSchema = z
  .object({
    imageKey: z.string().min(1).max(200).nullable().optional(),
    imageUrl: z.url().nullable().optional(),
    /** Inventory category of the item; null when it has none. */
    categoryId: z.uuid().nullable().optional(),
  })
  .strict();

const catalogCategorySchema = z
  .object({ categoryId: z.uuid(), name: z.string().min(1).max(80) })
  .strict();

/**
 * An active inventory item that has no price in this customer's price list.
 * It is named at the top of the catalog so the customer does not mistake the
 * missing row for missing data; it stays out of `items` because it cannot be
 * priced or ordered yet.
 */
const unpricedCatalogItemSchema = z
  .object({
    itemId: z.uuid(),
    itemSku: z.string().min(1).max(40),
    itemName: z.string().min(1).max(160),
  })
  .strict();

export const catalogResponseSchema = z
  .object({
    customerId: z.uuid(),
    priceListId: z.uuid().nullable(),
    priceListCode: z.string().nullable(),
    items: z.array(
      catalogItemSchema
        .extend({
          availability: availabilitySchema.nullable(),
          ...catalogItemImageSchema.shape,
        })
        .strict(),
    ),
    unpriced: z.array(unpricedCatalogItemSchema).optional(),
    /** Active inventory categories that have at least one priced item. */
    categories: z.array(catalogCategorySchema).optional(),
    total: z.int().min(0),
    limit: z.int().min(1).max(200),
    offset: z.int().min(0),
  })
  .strict();

// The key travels in the header (`Idempotency-Key`), never in the body.
export const createOrderBodySchema = orderCreateMessageSchema
  .omit({
    actor: true,
    source: true,
    customerId: true,
    idempotencyKey: true,
  })
  .superRefine((body, context) => {
    if (
      body.deliveryMethod === 'PICKUP' &&
      body.requestedDeliveryDate === undefined
    ) {
      context.addIssue({
        code: 'custom',
        path: ['requestedDeliveryDate'],
        message: 'Pickup orders require a requestedDeliveryDate',
      });
    }
  });
