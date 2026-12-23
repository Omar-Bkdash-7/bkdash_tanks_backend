import { describe, expect, it } from 'vitest';
import {
  createBodySchema as paymentCreateBody,
  listQuerySchema as paymentsListQuery,
} from '../procurement/supplier-payments.controller.js';
import {
  createBodySchema as invoiceCreateBody,
  listQuerySchema as invoicesListQuery,
  updateBodySchema as invoiceUpdateBody,
} from '../procurement/purchase-invoices.controller.js';
import {
  fuelListQuery,
  runsListQuery,
} from '../production/production.schemas.js';
import { periodQuery } from '../production/production-reports.controller.js';

const dates = [
  ['supplierPayments.from', paymentsListQuery.shape.from],
  ['supplierPayments.to', paymentsListQuery.shape.to],
  ['supplierPaymentCreate.paymentDate', paymentCreateBody.shape.paymentDate],
  ['purchaseInvoices.from', invoicesListQuery.shape.from],
  ['purchaseInvoices.to', invoicesListQuery.shape.to],
  ['purchaseInvoiceCreate.invoiceDate', invoiceCreateBody.shape.invoiceDate],
  ['purchaseInvoiceCreate.dueDate', invoiceCreateBody.shape.dueDate],
  ['purchaseInvoiceUpdate.invoiceDate', invoiceUpdateBody.shape.invoiceDate],
  ['purchaseInvoiceUpdate.dueDate', invoiceUpdateBody.shape.dueDate],
  ['productionRuns.from', runsListQuery.shape.from],
  ['productionRuns.to', runsListQuery.shape.to],
  ['productionFuel.from', fuelListQuery.shape.from],
  ['productionFuel.to', fuelListQuery.shape.to],
  ['reportPeriod.from', periodQuery.shape.from],
  ['reportPeriod.to', periodQuery.shape.to],
] as const;

/**
 * Query parameters and bodies are the gateway's own boundary: a `YYYY-MM-DD`
 * that is not a real day has to be refused here (400/422), not passed to a
 * service that turns it into a Date and rolls `2026-02-31` into 3 March.
 */
describe('gateway business dates', () => {
  it.each(dates)('%s refuses an impossible day', (_name, schema) => {
    expect(schema.safeParse('2026-02-31').success).toBe(false);
    expect(schema.safeParse('2026-04-31').success).toBe(false);
    expect(schema.safeParse('2025-02-29').success).toBe(false);
    expect(schema.safeParse('01/04/2026').success).toBe(false);
  });

  it.each(dates)('%s accepts a real day', (_name, schema) => {
    expect(schema.safeParse('2026-03-02').success).toBe(true);
    expect(schema.safeParse('2024-02-29').success).toBe(true);
  });

  it('applies the rule to a whole query, leaving the date optional', () => {
    expect(paymentsListQuery.safeParse({}).success).toBe(true);
    expect(
      paymentsListQuery.safeParse({ from: '2026-03-02', to: '2026-03-09' })
        .success,
    ).toBe(true);
    const refused = paymentsListQuery.safeParse({ from: '2026-02-31' });
    expect(refused.success).toBe(false);
    if (refused.success) return;
    expect(refused.error.issues[0]?.path).toEqual(['from']);
  });
});
