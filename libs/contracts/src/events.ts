import { z } from 'zod';
import { movementTypeSchema } from './inventory.js';

/**
 * The auth events of the catalog (docs/design/12-events.md), typed here so
 * every producer and consumer shares one vocabulary. Event envelopes and
 * naming live in `envelope.ts`; this file pins the DATA payloads of the
 * named events.
 */

/** Customer self-registration (M1.5) — consumers: sales, notification. */
export const AUTH_USER_REGISTERED_EVENT = 'auth.user.registered.v1';

export const authUserRegisteredDataSchema = z
  .object({
    userId: z.uuid(),
    /** Canonical (lowercase, trimmed) — mirrors the users row. */
    email: z.string().max(254),
    /** E.164 — mirrors the users row, same rule as the register message. */
    phone: z.string().regex(/^\+[1-9]\d{1,14}$/, 'must be E.164'),
    fullName: z.string().min(1).max(120),
  })
  .strict();

export type AuthUserRegisteredData = z.infer<typeof authUserRegisteredDataSchema>;

/** Immediate session revocation (M1.5 logout / M1.6 suspension). */
export const AUTH_SESSION_REVOKED_EVENT = 'auth.session.revoked.v1';

/**
 * `sid` revokes ONE session; `userId` revokes EVERY session of the user.
 * Exactly one of the two is present — the schema is a closed union.
 */
export const authSessionRevokedDataSchema = z.union([
  z.object({ sid: z.uuid() }).strict(),
  z.object({ userId: z.uuid() }).strict(),
]);

export type AuthSessionRevokedData = z.infer<typeof authSessionRevokedDataSchema>;

/** Staff/admin account created by an ADMIN (M1.6) — consumer: notification. */
export const AUTH_USER_CREATED_EVENT = 'auth.user.created.v1';

/** The closed role set of the users table (docs/design/04-auth.md). */
export const userRoleSchema = z.enum(['ADMIN', 'STAFF', 'CUSTOMER']);

/** The role values, for consumers typing claims and role metadata. */
export type UserRole = z.infer<typeof userRoleSchema>;

/** The closed status set of the users table. */
export const userStatusSchema = z.enum(['PENDING', 'ACTIVE', 'SUSPENDED']);

/**
 * Data of the catalog row: `userId, email, role, locale (staff invitation)`.
 * Deliberately NO fullName/phone — the invitation email needs the address
 * and the language only.
 */
export const authUserCreatedDataSchema = z
  .object({
    userId: z.uuid(),
    email: z.string().max(254),
    role: userRoleSchema,
    locale: z.enum(['ar', 'en']),
  })
  .strict();

export type AuthUserCreatedData = z.infer<typeof authUserCreatedDataSchema>;

/** Status transitions (M1.6 suspend/activate) — consumers: sales, gateway. */
export const AUTH_USER_STATUS_CHANGED_EVENT = 'auth.user.status-changed.v1';

export const authUserStatusChangedDataSchema = z
  .object({
    userId: z.uuid(),
    from: userStatusSchema,
    to: userStatusSchema,
  })
  .strict();

export type AuthUserStatusChangedData = z.infer<
  typeof authUserStatusChangedDataSchema
>;

/**
 * Self-service erasure (P0.8) — consumer: sales, which anonymises the
 * customer master row while keeping every ledger, order and document row.
 * The payload is the id alone: the erased data must not travel through the
 * broker again.
 */
export const AUTH_USER_DELETED_EVENT = 'auth.user.deleted.v1';

export const authUserDeletedDataSchema = z.object({ userId: z.uuid() }).strict();

export type AuthUserDeletedData = z.infer<typeof authUserDeletedDataSchema>;

/**
 * The catalogue row changed (M2.2) — consumers: sales and the gateway, which
 * keep their own SKU/name snapshot so a document or a list row does not need a
 * synchronous call to inventory. `changeType` says what happened; ARCHIVED is
 * an item taken out of the catalogue, never a deleted row.
 */
export const INVENTORY_ITEM_CHANGED_EVENT = 'inventory.item.changed.v1';

export const inventoryItemChangedDataSchema = z
  .object({
    itemId: z.uuid(),
    changeType: z.enum(['CREATED', 'UPDATED', 'ARCHIVED']),
    sku: z.string().min(1).max(40),
    name: z.string().min(1).max(160),
    type: z.enum(['RAW_MATERIAL', 'CONSUMABLE', 'FINISHED_GOOD', 'TRADED_GOOD']),
    unitCode: z.string().min(1).max(10),
  })
  .strict();

export type InventoryItemChangedData = z.infer<
  typeof inventoryItemChangedDataSchema
>;

export type InventoryItemChangeType = InventoryItemChangedData['changeType'];

/**
 * The balance crossed below `minStockLevel` (M2.5) — consumer: notification.
 * Published ONCE per crossing, in the same transaction as the movement that
 * caused it, and again only after the balance recovered above the threshold
 * (docs/design/05-inventory.md rule 5, `lowStockAlertedAt`).
 */
export const INVENTORY_STOCK_LOW_EVENT = 'inventory.stock-low.v1';

export const inventoryStockLowDataSchema = z
  .object({
    itemId: z.uuid(),
    sku: z.string().min(1).max(40),
    onHand: z.string(),
    minStockLevel: z.string(),
  })
  .strict();

export type InventoryStockLowData = z.infer<typeof inventoryStockLowDataSchema>;

/**
 * A purchase invoice was confirmed (M2.7), flow 2 of 13-flows.md — consumer:
 * inventory, which applies PURCHASE movements and answers with
 * `inventory.movements-applied` / `rejected` (M2.8), and finance.
 *
 * Decimals travel as strings; `businessDate` is `YYYY-MM-DD`.
 */
export const PROCUREMENT_PURCHASE_INVOICE_CONFIRMED_EVENT =
  'procurement.purchase-invoice.confirmed.v1';

export const procurementPurchaseInvoiceConfirmedDataSchema = z
  .object({
    invoiceId: z.uuid(),
    supplierId: z.uuid(),
    currency: z.string().length(3),
    fxRate: z.string(),
    total: z.string(),
    totalBase: z.string(),
    businessDate: z.iso.date(),
    lines: z
      .array(
        z
          .object({
            lineId: z.uuid(),
            itemId: z.uuid(),
            quantity: z.string(),
            /** What inventory prices the PURCHASE movement at. */
            unitCostBase: z.string(),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

export type ProcurementPurchaseInvoiceConfirmedData = z.infer<
  typeof procurementPurchaseInvoiceConfirmedDataSchema
>;

/** A confirmed purchase invoice was cancelled (M2.7) — same consumers. */
export const PROCUREMENT_PURCHASE_INVOICE_CANCELLED_EVENT =
  'procurement.purchase-invoice.cancelled.v1';

export const procurementPurchaseInvoiceCancelledDataSchema = z
  .object({
    invoiceId: z.uuid(),
    reason: z.string().nullable(),
  })
  .strict();

export type ProcurementPurchaseInvoiceCancelledData = z.infer<
  typeof procurementPurchaseInvoiceCancelledDataSchema
>;

/**
 * A supplier payment was recorded (M2.9), flow 4 of 13-flows.md — consumer:
 * finance, which books the money out on the tender side. The payment's own
 * sides travel separately: what was handed over (`tender*`) and the debt it
 * settled (`settle*`); `accountId` is a soft reference into finance.
 */
export const PROCUREMENT_SUPPLIER_PAYMENT_RECORDED_EVENT =
  'procurement.supplier-payment.recorded.v1';

export const procurementSupplierPaymentRecordedDataSchema = z
  .object({
    paymentId: z.uuid(),
    supplierId: z.uuid(),
    supplierName: z.string(),
    tenderCurrency: z.string().length(3),
    tenderAmount: z.string(),
    fxRate: z.string(),
    baseAmount: z.string(),
    method: z.enum(['CASH', 'BANK_TRANSFER', 'OTHER']),
    accountId: z.uuid().nullable(),
    businessDate: z.iso.date(),
  })
  .strict();

export type ProcurementSupplierPaymentRecordedData = z.infer<
  typeof procurementSupplierPaymentRecordedDataSchema
>;

/** A supplier payment was voided (M2.9) — same consumer, by id only. */
export const PROCUREMENT_SUPPLIER_PAYMENT_VOIDED_EVENT =
  'procurement.supplier-payment.voided.v1';

export const procurementSupplierPaymentVoidedDataSchema = z
  .object({ paymentId: z.uuid() })
  .strict();

export type ProcurementSupplierPaymentVoidedData = z.infer<
  typeof procurementSupplierPaymentVoidedDataSchema
>;

/** `stock_movements.sourceType` on the wires of M2.8. */
export const stockSourceTypeEventSchema = z.enum([
  'PURCHASE_INVOICE',
  'PRODUCTION_RUN',
  'FUEL_USAGE',
  'SALES_INVOICE',
  'SALES_RETURN',
  'STOCK_ADJUSTMENT',
]);
export type EventStockSourceType = z.infer<typeof stockSourceTypeEventSchema>;

/**
 * Inventory applied a source document's movements (M2.8), the reply of flow 2
 * of 13-flows.md — consumers: procurement, sales, production, finance.
 * `valueBase` is quantity x unitCostBase, and `totalValueBase` is their sum.
 */
export const INVENTORY_MOVEMENTS_APPLIED_EVENT =
  'inventory.movements-applied.v1';

export const inventoryMovementsAppliedDataSchema = z
  .object({
    sourceType: stockSourceTypeEventSchema,
    sourceId: z.uuid(),
    /**
     * The document's business date (M5.9.1, additive). The applied movements
     * of a production run and of a fuel log price the period they belong to,
     * which is the document's day and not necessarily the day inventory
     * answered. Producers that answer a retry from the ledger may omit it; a
     * consumer then falls back to the envelope's `occurredAt`.
     */
    businessDate: z.iso.date().optional(),
    lines: z
      .array(
        z
          .object({
            lineId: z.uuid(),
            itemId: z.uuid(),
            quantity: z.string(),
            unitCostBase: z.string(),
            valueBase: z.string(),
            /**
             * The movement's type (M5.9.1, additive). finance needs it to tell
             * a run's costed outputs (`PRODUCTION_OUTPUT`) from the materials
             * it consumed — the quantity's sign alone cannot, because a
             * reversal is the negation of its original.
             */
            type: movementTypeSchema.optional(),
          })
          .strict(),
      )
      .min(1),
    totalValueBase: z.string(),
  })
  .strict();

export type InventoryMovementsAppliedData = z.infer<
  typeof inventoryMovementsAppliedDataSchema
>;

/**
 * Inventory refused a source document's movements (M2.8) — the `allowNegative`
 * policy of 05-inventory.md. The reasons are the engine's own
 * `{ itemId, requested, available }` bytes.
 */
export const INVENTORY_MOVEMENTS_REJECTED_EVENT =
  'inventory.movements-rejected.v1';

export const inventoryMovementsRejectedDataSchema = z
  .object({
    sourceType: stockSourceTypeEventSchema,
    sourceId: z.uuid(),
    reasons: z
      .array(
        z
          .object({
            itemId: z.uuid(),
            requested: z.string(),
            available: z.string(),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

export type InventoryMovementsRejectedData = z.infer<
  typeof inventoryMovementsRejectedDataSchema
>;

/**
 * A production run was completed (M3.3) — consumers: inventory, finance.
 *
 * The event is written in the SAME transaction that flips the run to
 * COMPLETED and sets `inventoryStatus = PENDING` (13-flows.md flow 3), so a
 * committed run always has its event and an event never describes a run that
 * was not completed. `allocationWeight` is the number inventory splits the
 * material cost by (07-production.md rule 1); `extraCostBase` is 0 in v1 and
 * exists so the shape does not change when it stops being 0.
 */
export const PRODUCTION_RUN_COMPLETED_EVENT =
  'production.run.completed.v1';

export const productionRunCompletedDataSchema = z
  .object({
    runId: z.uuid(),
    businessDate: z.iso.date(),
    materials: z
      .array(
        z
          .object({
            materialItemId: z.uuid(),
            /** What was actually consumed, not what was planned. */
            actualQty: z.string(),
          })
          .strict(),
      )
      .min(1),
    outputs: z
      .array(
        z
          .object({
            itemId: z.uuid(),
            goodQty: z.string(),
            rejectQty: z.string(),
            allocationWeight: z.string(),
          })
          .strict(),
      )
      .min(1),
    extraCostBase: z.string(),
  })
  .strict();

export type ProductionRunCompletedData = z.infer<
  typeof productionRunCompletedDataSchema
>;

/**
 * A completed run was reversed (M3.5) — consumer: inventory, finance.
 *
 * Inventory reverses every movement the run raised (`reversalOfId`), which is
 * how a wrong completion is undone: a second set of rows, never an edit of
 * the first (05-inventory.md). The run keeps its costs; only its status says
 * the stock went back.
 */
export const PRODUCTION_RUN_REVERSED_EVENT = 'production.run.reversed.v1';

export const productionRunReversedDataSchema = z
  .object({ runId: z.uuid() })
  .strict();

export type ProductionRunReversedData = z.infer<
  typeof productionRunReversedDataSchema
>;

/**
 * Fuel was logged on an equipment (M3.6) — consumer: inventory.
 *
 * Inventory consumes it as `FUEL_CONSUMPTION` at the current average and
 * answers with the cost, which is how a generator's diesel reaches the
 * period's production cost without production knowing any price.
 */
export const PRODUCTION_FUEL_USAGE_RECORDED_EVENT =
  'production.fuel-usage.recorded.v1';

export const productionFuelUsageRecordedDataSchema = z
  .object({
    usageId: z.uuid(),
    fuelItemId: z.uuid(),
    quantity: z.string(),
    equipmentId: z.uuid(),
    businessDate: z.iso.date(),
  })
  .strict();

export type ProductionFuelUsageRecordedData = z.infer<
  typeof productionFuelUsageRecordedDataSchema
>;

/**
 * A fuel log was voided (M3.6) — inventory reverses its consumption. The
 * document keeps its cost; the reversal is a second movement.
 */
export const PRODUCTION_FUEL_USAGE_VOIDED_EVENT =
  'production.fuel-usage.voided.v1';

export const productionFuelUsageVoidedDataSchema = z
  .object({ usageId: z.uuid() })
  .strict();

export type ProductionFuelUsageVoidedData = z.infer<
  typeof productionFuelUsageVoidedDataSchema
>;

/**
 * Staff approved a self-registered customer (M4.3, 08-sales.md rule 6) —
 * consumer: notification, which sends the approval email. `userId` and
 * `email` are the auth account the customer is linked to; `locale` is the
 * language the staff member approved in, because the customer's own locale
 * lives in auth and is not copied here.
 */
export const SALES_CUSTOMER_APPROVED_EVENT = 'sales.customer.approved.v1';

export const salesCustomerApprovedDataSchema = z
  .object({
    customerId: z.uuid(),
    userId: z.uuid(),
    email: z.string().max(254),
    locale: z.enum(['ar', 'en']),
  })
  .strict();

export type SalesCustomerApprovedData = z.infer<
  typeof salesCustomerApprovedDataSchema
>;

/**
 * An invoice was confirmed and submitted to inventory (M4.6, flow 1 of
 * 13-flows.md) — consumer: inventory, which issues the stock in M4.7.1.
 *
 * The event only carries what inventory needs to do its half: the lines and
 * their quantities, the order those lines belong to (so an existing
 * reservation can be consumed instead of reserved twice), and the
 * `idempotencyKey` inventory uses to ignore a republished duplicate. Costs
 * come back on `inventory.movements-applied.v1`.
 */
export const SALES_INVOICE_SUBMITTED_EVENT = 'sales.invoice.submitted.v1';

export const salesInvoiceSubmittedDataSchema = z
  .object({
    invoiceId: z.uuid(),
    invoiceNo: z.string().min(1).max(30),
    orderId: z.uuid().nullable(),
    customerId: z.uuid(),
    currency: z.string().length(3),
    /** The invoice date: the day the movements belong to. */
    businessDate: z.iso.date(),
    /** Deterministic per invoice, so a republish keeps the same key. */
    idempotencyKey: z.string().min(1).max(100),
    lines: z
      .array(
        z
          .object({
            lineId: z.uuid(),
            /** The order line whose reservation this invoice consumes. */
            orderLineId: z.uuid().nullable(),
            itemId: z.uuid(),
            quantity: z.string(),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

export type SalesInvoiceSubmittedData = z.infer<
  typeof salesInvoiceSubmittedDataSchema
>;

/**
 * A customer-app order was placed (M4.4) — consumer: notification, which
 * alerts the staff who may confirm it (`sales:write`). Staff orders start as
 * DRAFTs and never raise this event.
 */
export const SALES_ORDER_REQUESTED_EVENT = 'sales.order.requested.v1';

export const salesOrderRequestedDataSchema = z
  .object({
    orderId: z.uuid(),
    /** The staff alert prints the number, so the event carries it. */
    orderNo: z.string().min(1).max(30),
    customerName: z.string().min(1).max(160),
    total: z.string(),
    currency: z.string().length(3),
  })
  .strict();

export type SalesOrderRequestedData = z.infer<
  typeof salesOrderRequestedDataSchema
>;

/**
 * An order was confirmed by staff (M4.4) — consumers: inventory (reserves the
 * stock, M4.5) and notification.
 */
export const SALES_ORDER_CONFIRMED_EVENT = 'sales.order.confirmed.v1';

export const salesOrderConfirmedDataSchema = z
  .object({
    orderId: z.uuid(),
    customerId: z.uuid(),
    /** The auth account behind the customer (P0.7 push, additive/optional). */
    userId: z.uuid().optional(),
    /** The staff-facing order number (P0.7 push, additive/optional). */
    orderNo: z.string().min(1).max(30).optional(),
    lines: z
      .array(
        z
          .object({
            lineId: z.uuid(),
            itemId: z.uuid(),
            quantity: z.string(),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

export type SalesOrderConfirmedData = z.infer<
  typeof salesOrderConfirmedDataSchema
>;

/**
 * Inventory answered the hold an order asked for (M4.5) — consumer: sales,
 * which flips `reservationStatus` to APPLIED. `lines` are the order's lines
 * that were actually reserved.
 */
export const INVENTORY_RESERVATION_APPLIED_EVENT =
  'inventory.reservation-applied.v1';

export const inventoryReservationAppliedDataSchema = z
  .object({
    orderId: z.uuid(),
    lines: z
      .array(
        z
          .object({
            lineId: z.uuid(),
            quantity: z.string(),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

export type InventoryReservationAppliedData = z.infer<
  typeof inventoryReservationAppliedDataSchema
>;

/**
 * Inventory could not cover the whole order (M4.5) — consumer: sales, which
 * flips `reservationStatus` to FAILED. `reasons` names each short item with
 * the quantity asked for and the quantity that was available.
 */
export const INVENTORY_RESERVATION_REJECTED_EVENT =
  'inventory.reservation-rejected.v1';

export const inventoryReservationRejectedDataSchema = z
  .object({
    orderId: z.uuid(),
    reasons: z
      .array(
        z
          .object({
            itemId: z.uuid(),
            requested: z.string(),
            available: z.string(),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

export type InventoryReservationRejectedData = z.infer<
  typeof inventoryReservationRejectedDataSchema
>;

/**
 * Sales finished the invoice saga (M4.7.2, flow 1 step 3) — consumers: finance
 * (revenue and cost of goods sold) and reporting.
 *
 * Written in the same transaction that stores the costs inventory used, moves
 * the invoice to CONFIRMED and appends the customer's `INVOICE` ledger entry,
 * so the event never describes a debt that does not exist. `businessDate` is
 * the invoice date and `cogsBase` is the positive cost of the goods sold (the
 * reply's negative values without their sign). The data is 12-events.md's row
 * for this event, plus the invoice number and order (additive fields).
 */
export const SALES_INVOICE_CONFIRMED_EVENT = 'sales.invoice.confirmed.v1';

export const salesInvoiceConfirmedDataSchema = z
  .object({
    invoiceId: z.uuid(),
    invoiceNo: z.string().min(1).max(30),
    orderId: z.uuid().nullable(),
    customerId: z.uuid(),
    currency: z.string().length(3),
    fxRate: z.string(),
    businessDate: z.iso.date(),
    total: z.string(),
    totalBase: z.string(),
    cogsBase: z.string(),
  })
  .strict();

export type SalesInvoiceConfirmedData = z.infer<
  typeof salesInvoiceConfirmedDataSchema
>;

/**
 * A customer payment was received (M4.8), flow 4 of 13-flows.md — consumers:
 * finance (books the money in) and notification. The two sides travel as
 * 12-events.md lists them: what was handed over (`tender*`, `fxRate` = BASE
 * per tender unit, `baseAmount`) and the method it came in by.
 */
export const SALES_PAYMENT_RECEIVED_EVENT = 'sales.payment.received.v1';

export const salesPaymentReceivedDataSchema = z
  .object({
    paymentId: z.uuid(),
    customerId: z.uuid(),
    customerName: z.string(),
    tenderCurrency: z.string().length(3),
    tenderAmount: z.string(),
    fxRate: z.string(),
    baseAmount: z.string(),
    method: z.enum(['CASH', 'BANK_TRANSFER', 'OTHER']),
    accountId: z.uuid().nullable(),
    businessDate: z.iso.date(),
  })
  .strict();

export type SalesPaymentReceivedData = z.infer<
  typeof salesPaymentReceivedDataSchema
>;

/**
 * An advance was paid the moment it was recorded (M5.2) — consumer: finance
 * (M5.7 books it as ADVANCE_PAYMENT). 12-events.md lists the payload; the
 * account is optional because a cash advance may name none.
 */
export const HR_ADVANCE_PAID_EVENT = 'hr.advance.paid.v1';

export const hrAdvancePaidDataSchema = z
  .object({
    adjustmentId: z.uuid(),
    workerId: z.uuid(),
    workerName: z.string(),
    amount: z.string(),
    currency: z.string().length(3),
    /** BASE per one unit of `currency`. */
    fxRate: z.string(),
    accountId: z.uuid().nullable(),
    businessDate: z.iso.date(),
  })
  .strict();

export type HrAdvancePaidData = z.infer<typeof hrAdvancePaidDataSchema>;

/**
 * An advance was voided (M5.2). Consumer: finance, by id only — the same shape
 * `sales.payment.voided.v1` uses, because reversing an entry needs nothing
 * more than the thing that no longer stands.
 *
 * Published ONLY when the paid event already left the outbox; an advance voided
 * before its paid event was published has that pending row cancelled instead,
 * so finance never hears about money that never moved.
 */
export const HR_ADVANCE_VOIDED_EVENT = 'hr.advance.voided.v1';

export const hrAdvanceVoidedDataSchema = z
  .object({ adjustmentId: z.uuid() })
  .strict();

export type HrAdvanceVoidedData = z.infer<typeof hrAdvanceVoidedDataSchema>;

/**
 * One wage item was paid (M5.4, 09-hr.md rule 4). Consumer: finance (M5.7 books
 * it as WAGE_PAYMENT). Every payment carries its own method and account, so
 * wages can be paid on different days; the period name is what a report groups
 * them by.
 */
export const HR_WAGE_PAID_EVENT = 'hr.wage.paid.v1';

export const hrWagePaidDataSchema = z
  .object({
    payrollItemId: z.uuid(),
    workerId: z.uuid(),
    workerName: z.string(),
    netAmount: z.string(),
    currency: z.string().length(3),
    /** BASE per one unit of `currency`. */
    fxRate: z.string(),
    accountId: z.uuid().nullable(),
    periodName: z.string(),
    businessDate: z.iso.date(),
  })
  .strict();

export type HrWagePaidData = z.infer<typeof hrWagePaidDataSchema>;

/** A customer payment was voided (M4.8) — consumer: finance, by id only. */
export const SALES_PAYMENT_VOIDED_EVENT = 'sales.payment.voided.v1';

export const salesPaymentVoidedDataSchema = z
  .object({ paymentId: z.uuid() })
  .strict();

export type SalesPaymentVoidedData = z.infer<
  typeof salesPaymentVoidedDataSchema
>;

/**
 * A confirmed invoice was cancelled (M4.9, 08-sales.md rule 4) — consumers:
 * inventory (restocks the goods at the original cost, M4.9) and finance.
 *
 * The lines are the invoice's own, with the cost inventory reported at
 * confirmation: the reversal has to give back exactly what it took, at exactly
 * what it cost that day. `reason` is the staff's note, when there is one.
 */
export const SALES_INVOICE_CANCELLED_EVENT = 'sales.invoice.cancelled.v1';

export const salesInvoiceCancelledDataSchema = z
  .object({
    invoiceId: z.uuid(),
    invoiceNo: z.string().min(1).max(30),
    reason: z.string().nullable(),
    businessDate: z.iso.date(),
    lines: z
      .array(
        z
          .object({
            lineId: z.uuid(),
            itemId: z.uuid(),
            quantity: z.string(),
            unitCostBase: z.string().nullable(),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

export type SalesInvoiceCancelledData = z.infer<
  typeof salesInvoiceCancelledDataSchema
>;

/**
 * A return was confirmed (M4.9, 08-sales.md rule 5) — consumers: inventory
 * (restocks the `RESTOCK` lines only) and finance (the credit).
 *
 * `unitCostBase` is the invoice line's cost, so a restock goes back in at the
 * value it left at; `condition` is per line, because one return may bring some
 * goods back to stock and scrap the rest.
 */
export const SALES_RETURN_CONFIRMED_EVENT = 'sales.return.confirmed.v1';

export const salesReturnConfirmedDataSchema = z
  .object({
    returnId: z.uuid(),
    returnNo: z.string().min(1).max(30),
    invoiceId: z.uuid(),
    customerId: z.uuid(),
    currency: z.string().length(3),
    businessDate: z.iso.date(),
    totalBase: z.string(),
    lines: z
      .array(
        z
          .object({
            lineId: z.uuid(),
            invoiceLineId: z.uuid(),
            itemId: z.uuid(),
            quantity: z.string(),
            condition: z.enum(['RESTOCK', 'SCRAP']),
            unitCostBase: z.string().nullable(),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

export type SalesReturnConfirmedData = z.infer<
  typeof salesReturnConfirmedDataSchema
>;

/**
 * A new official exchange rate was entered (M5.6, 10-finance.md
 * `exchange_rates`). Consumer: the gateway (M5.6 refreshes its cached current
 * rate and warns when a document's rate deviates from it).
 */
export const FINANCE_EXCHANGE_RATE_UPDATED_EVENT =
  'finance.exchange-rate.updated.v1';

export const financeExchangeRateUpdatedDataSchema = z
  .object({
    currency: z.string().length(3),
    /** BASE per one unit of `currency`. */
    rate: z.string(),
    effectiveAt: z.iso.datetime(),
  })
  .strict();

export type FinanceExchangeRateUpdatedData = z.infer<
  typeof financeExchangeRateUpdatedDataSchema
>;

/** An order was cancelled (M4.4) — consumer: inventory releases the hold. */
export const SALES_ORDER_CANCELLED_EVENT = 'sales.order.cancelled.v1';

export const salesOrderCancelledDataSchema = z
  .object({
    orderId: z.uuid(),
    reason: z.string().nullable(),
    /** The auth account behind the customer (P0.7 push, additive/optional). */
    userId: z.uuid().optional(),
    /** The staff-facing order number (P0.7 push, additive/optional). */
    orderNo: z.string().min(1).max(30).optional(),
  })
  .strict();

export type SalesOrderCancelledData = z.infer<
  typeof salesOrderCancelledDataSchema
>;
