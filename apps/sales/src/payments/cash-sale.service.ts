import {
  cashSaleCreateResponseSchema,
  type CashSaleCreateMessage,
  type CashSaleCreateResponse,
} from '@bkdash/contracts';
import { claim, complete, discard, readLive, requestHash } from '@bkdash/idempotency';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { InvoiceService } from '../invoices/invoice.service.js';
import type { CustomerPaymentsService } from './customer-payments.service.js';

/**
 * The counter sale of 08-sales.md rule 2 (M4.8): "an invoice plus a full
 * payment in the same request with one Idempotency-Key".
 *
 * The command composes the two documents that already exist rather than
 * duplicating their rules: the invoice is written and submitted by
 * `InvoiceService` (pricing, credit limit, the inventory saga) and the receipt
 * is recorded by `CustomerPaymentsService` in the invoice currency for exactly
 * the invoice total, allocated to that invoice. The invoice is still
 * `CONFIRMING` when the payment is allocated — that is deliberate: the debt
 * exists from confirmation (ADR-045 measures it as exposure and advances the
 * order's `invoicedQty`) and a rejection releases the allocation back to
 * customer credit (ADR-047 as amended by ADR-048).
 *
 * The three writes are separate transactions, each with its own idempotency:
 * the outer key covers the command, and the confirm and the payment use keys
 * derived from it, so a retry can never submit twice or pay twice. A failure
 * after the invoice was written returns its id and is stored under the key —
 * the caller continues from that invoice instead of creating a second one.
 */

/** The idempotency scope of `sales.cash-sales.create`. */
const CASH_SALE_SCOPE = 'sales.cash-sales.create';
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1_000;

/** `idempotency_keys.key` is VARCHAR(100); the prefix stays legible. */
function derivedKey(prefix: string, key: string): string {
  return `${prefix}:${key.slice(0, 90)}`;
}

export class CashSaleService {
  private readonly prisma: PrismaService;
  private readonly invoices: InvoiceService;
  private readonly payments: CustomerPaymentsService;

  constructor(deps: {
    prisma: PrismaService;
    invoices: InvoiceService;
    payments: CustomerPaymentsService;
  }) {
    this.prisma = deps.prisma;
    this.invoices = deps.invoices;
    this.payments = deps.payments;
  }

  async create(message: CashSaleCreateMessage): Promise<CashSaleCreateResponse> {
    const key = message.idempotencyKey;
    const hash = requestHash('POST', CASH_SALE_SCOPE, {
      ...message,
      idempotencyKey: undefined,
    });
    const owned = await claim(this.prisma, {
      scope: CASH_SALE_SCOPE,
      key,
      requestHash: hash,
      expiresAt: new Date(Date.now() + IDEMPOTENCY_TTL_MS),
    });
    if (!owned) {
      const record = await readLive(this.prisma, CASH_SALE_SCOPE, key);
      if (record === null) {
        return { ok: false, reason: 'request_in_progress' };
      }
      if (record.requestHash !== hash) {
        return { ok: false, reason: 'key_conflict' };
      }
      if (record.status === 'COMPLETED') {
        return cashSaleCreateResponseSchema.parse(record.responseBody);
      }
      return { ok: false, reason: 'request_in_progress' };
    }

    const { response, invoiceWritten } = await this.run(message);

    // Only a refusal that wrote nothing may be retried with the same key: once
    // the invoice exists, the answer is stored, so a retry never writes a
    // second invoice and pays it twice.
    if (response.ok || invoiceWritten) {
      await complete(this.prisma, {
        scope: CASH_SALE_SCOPE,
        key,
        requestHash: hash,
        responseCode: 200,
        responseBody: response,
      });
    } else {
      await discard(this.prisma, CASH_SALE_SCOPE, key);
    }
    return response;
  }

  private async run(
    message: CashSaleCreateMessage,
  ): Promise<{ response: CashSaleCreateResponse; invoiceWritten: boolean }> {
    const invoiceResult = await this.invoices.create({
      actor: message.actor,
      // The same cost visibility the caller asked for travels to both halves.
      permissions: message.permissions,
      customerId: message.customerId,
      ...(message.customerName === undefined
        ? {}
        : { customerName: message.customerName }),
      ...(message.customerPhone === undefined
        ? {}
        : { customerPhone: message.customerPhone }),
      currency: message.currency,
      ...(message.fxRate === undefined ? {} : { fxRate: message.fxRate }),
      ...(message.conversionRate === undefined
        ? {}
        : { conversionRate: message.conversionRate }),
      ...(message.invoiceDate === undefined
        ? {}
        : { invoiceDate: message.invoiceDate }),
      ...(message.dueDate === undefined ? {} : { dueDate: message.dueDate }),
      deliveryMethod: 'PICKUP',
      ...(message.note === undefined ? {} : { note: message.note }),
      lines: message.lines,
    });
    if (!invoiceResult.ok) {
      return { response: invoiceResult, invoiceWritten: false };
    }
    const invoice = invoiceResult.invoice;

    const confirmed = await this.invoices.confirm({
      actor: message.actor,
      permissions: message.permissions,
      invoiceId: invoice.invoiceId,
      idempotencyKey: derivedKey('cash', message.idempotencyKey),
    });
    if (!confirmed.ok) {
      return {
        response: {
          ok: false,
          reason: confirmed.reason,
          invoiceId: invoice.invoiceId,
        },
        invoiceWritten: true,
      };
    }

    const payment = await this.payments.create({
      actor: message.actor,
      customerId: message.customerId,
      paymentDate: invoice.invoiceDate,
      tenderCurrency: message.tenderCurrency,
      tenderAmount: message.tenderAmount,
      ...(message.tenderFxRate === undefined
        ? {}
        : { fxRate: message.tenderFxRate }),
      settleCurrency: invoice.currency,
      settleAmount: invoice.total,
      method: message.method,
      ...(message.accountId === undefined
        ? {}
        : { accountId: message.accountId }),
      ...(message.reference === undefined
        ? {}
        : { reference: message.reference }),
      ...(message.paymentNote === undefined
        ? {}
        : { note: message.paymentNote }),
      allocations: [{ invoiceId: invoice.invoiceId, amount: invoice.total }],
      idempotencyKey: derivedKey('cash', message.idempotencyKey),
    });
    if (!payment.ok) {
      return {
        response: {
          ok: false,
          reason: payment.reason,
          invoiceId: invoice.invoiceId,
        },
        invoiceWritten: true,
      };
    }

    // The confirmation's snapshot predates the receipt; the caller wants the
    // invoice as it stands now — `CONFIRMING` and already `PAID`.
    const refreshed = await this.invoices.get({ invoiceId: invoice.invoiceId });
    return {
      response: {
        ok: true,
        invoice: refreshed.ok ? refreshed.invoice : confirmed.invoice,
        payment: payment.payment,
      },
      invoiceWritten: true,
    };
  }
}
