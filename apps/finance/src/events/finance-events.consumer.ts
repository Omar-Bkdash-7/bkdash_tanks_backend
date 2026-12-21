import {
  HR_ADVANCE_PAID_EVENT,
  HR_ADVANCE_VOIDED_EVENT,
  HR_WAGE_PAID_EVENT,
  INVENTORY_MOVEMENTS_APPLIED_EVENT,
  PROCUREMENT_PURCHASE_INVOICE_CANCELLED_EVENT,
  PROCUREMENT_PURCHASE_INVOICE_CONFIRMED_EVENT,
  PROCUREMENT_SUPPLIER_PAYMENT_RECORDED_EVENT,
  PROCUREMENT_SUPPLIER_PAYMENT_VOIDED_EVENT,
  PRODUCTION_FUEL_USAGE_VOIDED_EVENT,
  PRODUCTION_RUN_COMPLETED_EVENT,
  PRODUCTION_RUN_REVERSED_EVENT,
  SALES_INVOICE_CANCELLED_EVENT,
  SALES_INVOICE_CONFIRMED_EVENT,
  SALES_PAYMENT_RECEIVED_EVENT,
  SALES_PAYMENT_VOIDED_EVENT,
  SALES_RETURN_CONFIRMED_EVENT,
  hrAdvancePaidDataSchema,
  hrAdvanceVoidedDataSchema,
  hrWagePaidDataSchema,
  inventoryMovementsAppliedDataSchema,
  procurementPurchaseInvoiceCancelledDataSchema,
  procurementPurchaseInvoiceConfirmedDataSchema,
  procurementSupplierPaymentRecordedDataSchema,
  procurementSupplierPaymentVoidedDataSchema,
  productionFuelUsageVoidedDataSchema,
  productionRunCompletedDataSchema,
  productionRunReversedDataSchema,
  salesInvoiceCancelledDataSchema,
  salesInvoiceConfirmedDataSchema,
  salesPaymentReceivedDataSchema,
  salesPaymentVoidedDataSchema,
  salesReturnConfirmedDataSchema,
  type EventEnvelope,
} from '@bkdash/contracts';
import { randomUUID } from 'node:crypto';
import { PoisonMessageError } from '@bkdash/messaging';
import { IdempotentConsumer } from '@bkdash/outbox';
import type { RawSqlClient } from '@bkdash/outbox';
import { Decimal } from 'decimal.js';
import type { Logger as PinoLogger } from 'pino';
import type { Prisma } from '../generated/prisma/client.js';
import {
  METRIC_KEYS,
  applyFacts,
  reverseFacts,
  type MetricFactInput,
} from '../metrics/metrics.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/** The queue pair of one producer (12-events `<consumer>.<producer>`). */
export const FINANCE_SALES_QUEUE = 'finance.sales';
export const FINANCE_SALES_DLQ = 'finance.sales.dlq';
export const FINANCE_PROCUREMENT_QUEUE = 'finance.procurement';
export const FINANCE_PROCUREMENT_DLQ = 'finance.procurement.dlq';
export const FINANCE_HR_QUEUE = 'finance.hr';
export const FINANCE_HR_DLQ = 'finance.hr.dlq';
export const FINANCE_PRODUCTION_QUEUE = 'finance.production';
export const FINANCE_PRODUCTION_DLQ = 'finance.production.dlq';
export const FINANCE_INVENTORY_QUEUE = 'finance.inventory';
export const FINANCE_INVENTORY_DLQ = 'finance.inventory.dlq';

/** The ledger entry types the payment events book. */
type MoneyIn = 'CUSTOMER_PAYMENT';
type MoneyOut = 'SUPPLIER_PAYMENT' | 'ADVANCE_PAYMENT' | 'WAGE_PAYMENT';
type BookedEntry = MoneyIn | MoneyOut;

/**
 * Where a booked entry came from: the ledger's source columns and the
 * idempotency key are one fact, so they live in one table instead of being
 * repeated at every call site.
 */
const SOURCES: Record<
  BookedEntry,
  { service: string; type: string; key: (id: string) => string }
> = {
  CUSTOMER_PAYMENT: {
    service: 'sales',
    type: 'SalesPayment',
    key: (id) => `ledger:sales:payment:${id}`,
  },
  SUPPLIER_PAYMENT: {
    service: 'procurement',
    type: 'SupplierPayment',
    key: (id) => `ledger:procurement:payment:${id}`,
  },
  ADVANCE_PAYMENT: {
    service: 'hr',
    type: 'WageAdjustment',
    key: (id) => `ledger:hr:advance:${id}`,
  },
  WAGE_PAYMENT: {
    service: 'hr',
    type: 'PayrollItem',
    key: (id) => `ledger:hr:wage:${id}`,
  },
};

interface FinanceEventsConsumerOptions {
  client: PrismaService;
  queue: string;
  dlq: string;
  baseCurrency: string;
  logger?: PinoLogger;
  prefetch?: number;
}

/**
 * The finance event consumers (M5.7 and M5.8): every money fact another service
 * reports becomes a signed ledger entry and a `daily_metrics` fact, in the
 * consumer's transaction.
 *
 * Ledger (M5.7):
 * - `sales.payment.received` → `+tenderAmount` `CUSTOMER_PAYMENT`, voided →
 *   the mirror; `sales.collected` moves with it.
 * - `procurement.supplier-payment.recorded` → `-tenderAmount`
 *   `SUPPLIER_PAYMENT`, voided → the mirror; `purchases.paid` moves with it.
 * - `hr.wage.paid` → `-netAmount` `WAGE_PAYMENT` (+ `wages.paid`);
 *   `hr.advance.paid` → `-amount` `ADVANCE_PAYMENT` (cash out only: the net
 *   wage is what `wages.paid` counts, so an advance is not counted twice).
 *
 * Projections (M5.8): `sales.invoiced`, `sales.cogs`, `sales.returned`,
 * `purchases.invoiced` from the invoices, and `production.good-units` /
 * `production.reject-units` per output item. Cancellations and reversals
 * mirror the facts of their document — the events carry ids, not amounts.
 *
 * Costs (M5.9.1): inventory's `movements-applied` adds the two facts the
 * tank-cost report needs — `production.material-cost` per produced item and
 * `production.fuel-cost` for the period.
 *
 * **The account** (rule 4) is the event's `accountId` when it names one, else
 * the currency's default. Accounts are never created here: a payment that
 * cannot be booked is a `PoisonMessageError` — alerted and DLQ'd immediately
 * instead of waiting three retries against the same unchanged data.
 *
 * **Idempotency** is two-layered everywhere: `processed_messages` for the same
 * event delivered twice, and the fact's own key for a NEW event id describing
 * an already-booked document.
 */
export class FinanceEventsConsumer extends IdempotentConsumer {
  private readonly logger?: PinoLogger;
  private readonly baseCurrency: string;

  constructor(
    channel: import('amqplib').ConfirmChannel,
    options: FinanceEventsConsumerOptions,
  ) {
    super(channel, options.queue, options.dlq, {
      consumerName: 'finance-events',
      client: options.client,
      prefetch: options.prefetch,
    });
    this.logger = options.logger;
    this.baseCurrency = options.baseCurrency;
  }

  protected async apply(
    tx: RawSqlClient,
    envelope: EventEnvelope,
  ): Promise<void> {
    const client = tx as unknown as Prisma.TransactionClient;

    if (envelope.type === SALES_PAYMENT_RECEIVED_EVENT) {
      const data = salesPaymentReceivedDataSchema.parse(envelope.data);
      await this.book(client, envelope, {
        kind: 'CUSTOMER_PAYMENT',
        sourceId: data.paymentId,
        accountId: data.accountId,
        amount: data.tenderAmount,
        currency: data.tenderCurrency,
        fxRate: data.fxRate,
        amountBase: data.baseAmount,
        counterparty: {
          type: 'CUSTOMER',
          id: data.customerId,
          name: data.customerName,
        },
        businessDate: data.businessDate,
        description: `Customer payment ${data.paymentId} (${data.method})`,
      });
      return;
    }

    if (envelope.type === SALES_PAYMENT_VOIDED_EVENT) {
      const data = salesPaymentVoidedDataSchema.parse(envelope.data);
      await this.reversePayment(
        client,
        envelope,
        'CUSTOMER_PAYMENT',
        data.paymentId,
      );
      return;
    }

    if (envelope.type === SALES_INVOICE_CONFIRMED_EVENT) {
      const data = salesInvoiceConfirmedDataSchema.parse(envelope.data);
      await applyFacts(client, [
        {
          metricKey: METRIC_KEYS.salesInvoiced,
          currency: data.currency,
          amount: data.total,
          amountBase: data.totalBase,
          count: 1,
          businessDate: day(data.businessDate),
          sourceService: 'sales',
          sourceType: 'SalesInvoice',
          sourceId: data.invoiceId,
        },
        {
          metricKey: METRIC_KEYS.salesCogs,
          currency: this.baseCurrency,
          amount: data.cogsBase,
          amountBase: data.cogsBase,
          businessDate: day(data.businessDate),
          sourceService: 'sales',
          sourceType: 'SalesInvoice',
          sourceId: data.invoiceId,
        },
      ]);
      return;
    }

    if (envelope.type === SALES_INVOICE_CANCELLED_EVENT) {
      const data = salesInvoiceCancelledDataSchema.parse(envelope.data);
      await reverseFacts(client, 'SalesInvoice', data.invoiceId);
      return;
    }

    if (envelope.type === SALES_RETURN_CONFIRMED_EVENT) {
      const data = salesReturnConfirmedDataSchema.parse(envelope.data);
      await applyFacts(client, [
        {
          metricKey: METRIC_KEYS.salesReturned,
          currency: this.baseCurrency,
          amount: data.totalBase,
          amountBase: data.totalBase,
          count: 1,
          businessDate: day(data.businessDate),
          sourceService: 'sales',
          sourceType: 'SalesReturn',
          sourceId: data.returnId,
        },
      ]);
      return;
    }

    if (envelope.type === PROCUREMENT_PURCHASE_INVOICE_CONFIRMED_EVENT) {
      const data = procurementPurchaseInvoiceConfirmedDataSchema.parse(
        envelope.data,
      );
      await applyFacts(client, [
        {
          metricKey: METRIC_KEYS.purchasesInvoiced,
          currency: data.currency,
          amount: data.total,
          amountBase: data.totalBase,
          count: 1,
          businessDate: day(data.businessDate),
          sourceService: 'procurement',
          sourceType: 'PurchaseInvoice',
          sourceId: data.invoiceId,
        },
      ]);
      return;
    }

    if (envelope.type === PROCUREMENT_PURCHASE_INVOICE_CANCELLED_EVENT) {
      const data = procurementPurchaseInvoiceCancelledDataSchema.parse(
        envelope.data,
      );
      await reverseFacts(client, 'PurchaseInvoice', data.invoiceId);
      return;
    }

    if (envelope.type === PROCUREMENT_SUPPLIER_PAYMENT_RECORDED_EVENT) {
      const data = procurementSupplierPaymentRecordedDataSchema.parse(
        envelope.data,
      );
      await this.book(client, envelope, {
        kind: 'SUPPLIER_PAYMENT',
        sourceId: data.paymentId,
        accountId: data.accountId,
        amount: data.tenderAmount,
        currency: data.tenderCurrency,
        fxRate: data.fxRate,
        amountBase: data.baseAmount,
        counterparty: {
          type: 'SUPPLIER',
          id: data.supplierId,
          name: data.supplierName,
        },
        businessDate: data.businessDate,
        description: `Supplier payment ${data.paymentId} (${data.method})`,
      });
      return;
    }

    if (envelope.type === PROCUREMENT_SUPPLIER_PAYMENT_VOIDED_EVENT) {
      const data = procurementSupplierPaymentVoidedDataSchema.parse(
        envelope.data,
      );
      await this.reversePayment(
        client,
        envelope,
        'SUPPLIER_PAYMENT',
        data.paymentId,
      );
      return;
    }

    if (envelope.type === HR_ADVANCE_PAID_EVENT) {
      const data = hrAdvancePaidDataSchema.parse(envelope.data);
      await this.book(client, envelope, {
        kind: 'ADVANCE_PAYMENT',
        sourceId: data.adjustmentId,
        accountId: data.accountId,
        amount: data.amount,
        currency: data.currency,
        fxRate: data.fxRate,
        amountBase: baseOf(data.amount, data.fxRate),
        counterparty: { type: 'WORKER', id: data.workerId, name: data.workerName },
        businessDate: data.businessDate,
        description: `Advance ${data.adjustmentId} to ${data.workerName}`,
      });
      return;
    }

    if (envelope.type === HR_ADVANCE_VOIDED_EVENT) {
      const data = hrAdvanceVoidedDataSchema.parse(envelope.data);
      await this.reverseEntry(
        client,
        envelope,
        'ADVANCE_PAYMENT',
        data.adjustmentId,
      );
      return;
    }

    if (envelope.type === HR_WAGE_PAID_EVENT) {
      const data = hrWagePaidDataSchema.parse(envelope.data);
      await this.book(client, envelope, {
        kind: 'WAGE_PAYMENT',
        sourceId: data.payrollItemId,
        accountId: data.accountId,
        amount: data.netAmount,
        currency: data.currency,
        fxRate: data.fxRate,
        amountBase: baseOf(data.netAmount, data.fxRate),
        counterparty: { type: 'WORKER', id: data.workerId, name: data.workerName },
        businessDate: data.businessDate,
        description: `Wage ${data.periodName} to ${data.workerName}`,
      });
      return;
    }

    if (envelope.type === PRODUCTION_RUN_COMPLETED_EVENT) {
      const data = productionRunCompletedDataSchema.parse(envelope.data);
      const facts: MetricFactInput[] = [];
      for (const output of data.outputs) {
        for (const [metricKey, quantity] of [
          [METRIC_KEYS.productionGoodUnits, output.goodQty],
          [METRIC_KEYS.productionRejectUnits, output.rejectQty],
        ] as const) {
          facts.push({
            metricKey,
            // The design's dimension is the SKU; inventory owns that mapping,
            // so the item id stands in for it here.
            dimension: output.itemId,
            currency: this.baseCurrency,
            amount: quantity,
            amountBase: '0',
            businessDate: day(data.businessDate),
            sourceService: 'production',
            sourceType: 'ProductionRun',
            sourceId: data.runId,
          });
        }
      }
      await applyFacts(client, facts);
      return;
    }

    if (envelope.type === PRODUCTION_RUN_REVERSED_EVENT) {
      const data = productionRunReversedDataSchema.parse(envelope.data);
      await reverseFacts(client, 'ProductionRun', data.runId);
      return;
    }

    if (envelope.type === PRODUCTION_FUEL_USAGE_VOIDED_EVENT) {
      const data = productionFuelUsageVoidedDataSchema.parse(envelope.data);
      await reverseFacts(client, 'FuelUsage', data.usageId);
      return;
    }

    if (envelope.type === INVENTORY_MOVEMENTS_APPLIED_EVENT) {
      await this.projectAppliedCost(client, envelope);
      return;
    }

    // The queue is bound to its producer's patterns; anything else is a
    // topology mistake — ack it rather than spinning on it.
    this.logger?.warn(
      { type: envelope.type, queue: this.queue },
      'finance.events.unexpected_event',
    );
  }

  /**
   * The cost side of production (M5.9.1): inventory answers a completed run
   * with its costed outputs and a fuel log with what the fuel cost at the
   * current average. Both facts are keyed by the run or the log, so the mirror
   * `movements-applied` that follows a reversal inserts nothing — a run's and
   * a log's cost are reversed by their own events (`reverseFacts` above).
   */
  private async projectAppliedCost(
    tx: Prisma.TransactionClient,
    envelope: EventEnvelope,
  ): Promise<void> {
    const data = inventoryMovementsAppliedDataSchema.parse(envelope.data);
    // The document's day; a producer that answered from its ledger may omit it.
    const businessDate = day(
      data.businessDate ?? envelope.occurredAt.slice(0, 10),
    );

    if (data.sourceType === 'PRODUCTION_RUN') {
      // Only the OUTPUT lines: they are the run's cost (materials plus the
      // run's extra cost) per produced item. A reversal reports every line as
      // a consumption, so it contributes nothing here.
      const outputs = data.lines.filter(
        (line) =>
          line.type === 'PRODUCTION_OUTPUT' &&
          new Decimal(line.quantity).gt(0),
      );
      await applyFacts(
        tx,
        outputs.map((line) => ({
          metricKey: METRIC_KEYS.productionMaterialCost,
          dimension: line.itemId,
          currency: this.baseCurrency,
          amount: line.valueBase,
          amountBase: line.valueBase,
          businessDate,
          sourceService: 'inventory',
          sourceType: 'ProductionRun',
          sourceId: data.sourceId,
        })),
      );
      return;
    }

    if (data.sourceType === 'FUEL_USAGE') {
      // Inventory answers a fuel log with the negative of what it took out, and
      // its total is that sum: the cost is the magnitude.
      const cost = new Decimal(data.totalValueBase)
        .abs()
        .toFixed(2);
      await applyFacts(tx, [
        {
          metricKey: METRIC_KEYS.productionFuelCost,
          currency: this.baseCurrency,
          amount: cost,
          amountBase: cost,
          businessDate,
          sourceService: 'inventory',
          sourceType: 'FuelUsage',
          sourceId: data.sourceId,
        },
      ]);
    }
  }

  /**
   * One signed entry plus the metric it feeds, in this transaction. A void
   * event reverses both the same way: the ledger mirror and the fact mirror.
   */
  private async book(
    tx: Prisma.TransactionClient,
    envelope: EventEnvelope,
    entry: {
      kind: BookedEntry;
      sourceId: string;
      accountId: string | null;
      amount: string;
      currency: string;
      fxRate: string;
      amountBase: string;
      counterparty: {
        type: 'CUSTOMER' | 'SUPPLIER' | 'WORKER';
        id: string;
        name: string;
      };
      businessDate: string;
      description: string;
    },
  ): Promise<void> {
    const accountId = await this.accountFor(
      tx,
      entry.accountId,
      entry.currency,
      envelope,
    );
    const source = SOURCES[entry.kind];
    const sign = entry.kind === 'CUSTOMER_PAYMENT' ? 1 : -1;
    const amount = signed(entry.amount, sign);
    const amountBase = signed(entry.amountBase, sign);

    await this.insertEntry(tx, entry.kind, {
      accountId,
      amount,
      currency: entry.currency,
      fxRate: entry.fxRate,
      amountBase,
      sourceId: entry.sourceId,
      idempotencyKey: source.key(entry.sourceId),
      counterparty: entry.counterparty,
      businessDate: entry.businessDate,
      occurredAt: envelope.occurredAt,
      description: entry.description,
    });

    const metrics: MetricFactInput[] = [];
    if (entry.kind === 'CUSTOMER_PAYMENT') {
      metrics.push({
        metricKey: METRIC_KEYS.salesCollected,
        currency: entry.currency,
        amount,
        amountBase,
        count: 1,
        businessDate: day(entry.businessDate),
        sourceService: source.service,
        sourceType: source.type,
        sourceId: entry.sourceId,
      });
    }
    if (entry.kind === 'SUPPLIER_PAYMENT') {
      metrics.push({
        metricKey: METRIC_KEYS.purchasesPaid,
        currency: entry.currency,
        amount,
        amountBase,
        count: 1,
        businessDate: day(entry.businessDate),
        sourceService: source.service,
        sourceType: source.type,
        sourceId: entry.sourceId,
      });
    }
    if (entry.kind === 'WAGE_PAYMENT') {
      metrics.push({
        metricKey: METRIC_KEYS.wagesPaid,
        currency: entry.currency,
        amount,
        amountBase,
        count: 1,
        businessDate: day(entry.businessDate),
        sourceService: source.service,
        sourceType: source.type,
        sourceId: entry.sourceId,
      });
    }
    await applyFacts(tx, metrics);
  }

  /** A payment's void mirrors its entry and its projection fact. */
  private async reversePayment(
    tx: Prisma.TransactionClient,
    envelope: EventEnvelope,
    kind: 'CUSTOMER_PAYMENT' | 'SUPPLIER_PAYMENT',
    paymentId: string,
  ): Promise<void> {
    await this.reverseEntry(tx, envelope, kind, paymentId);
    await reverseFacts(tx, SOURCES[kind].type, paymentId);
  }

  /** The mirror of every entry one document wrote. */
  private async reverseEntry(
    tx: Prisma.TransactionClient,
    envelope: EventEnvelope,
    kind: BookedEntry,
    sourceId: string,
  ): Promise<void> {
    const source = SOURCES[kind];
    const originals = await tx.ledgerEntry.findMany({
      where: {
        sourceType: source.type,
        sourceId,
        reversalOfId: null,
      },
    });
    if (originals.length === 0) {
      throw new Error(
        `finance ledger: nothing booked for ${source.type} ${sourceId} to reverse`,
      );
    }

    for (const original of originals) {
      await this.insertEntry(tx, kind, {
        accountId: original.accountId,
        amount: new Decimal(original.amount.toString()).negated().toFixed(2),
        currency: original.currency,
        fxRate: original.fxRate.toString(),
        amountBase: new Decimal(original.amountBase.toString())
          .negated()
          .toFixed(2),
        sourceId: original.sourceId,
        reversalOfId: original.id,
        idempotencyKey: `ledger:void:${original.id}`,
        counterparty: {
          type: original.counterpartyType as 'CUSTOMER' | 'SUPPLIER' | 'WORKER',
          id: original.counterpartyId ?? '',
          name: original.counterpartyName ?? '',
        },
        businessDate: original.businessDate,
        occurredAt: envelope.occurredAt,
        description: `Reversal of ${original.idempotencyKey}`,
      });
    }
  }

  /** One ledger insert; a unique-key hit means it is already booked. */
  private async insertEntry(
    tx: Prisma.TransactionClient,
    kind: BookedEntry,
    entry: {
      accountId: string;
      amount: string;
      currency: string;
      fxRate: string;
      amountBase: string;
      sourceId: string;
      idempotencyKey: string;
      reversalOfId?: string;
      counterparty: {
        type: 'CUSTOMER' | 'SUPPLIER' | 'WORKER';
        id: string;
        name: string;
      };
      businessDate: Date | string;
      occurredAt: string;
      description: string;
    },
  ): Promise<void> {
    const source = SOURCES[kind];
    const inserted = await tx.$executeRawUnsafe(
      INSERT_ENTRY_SQL,
      randomUUID(),
      entry.accountId,
      entry.amount,
      entry.currency,
      entry.fxRate,
      entry.amountBase,
      kind,
      source.service,
      source.type,
      entry.sourceId,
      entry.counterparty.type,
      entry.counterparty.id,
      entry.counterparty.name,
      entry.reversalOfId ?? null,
      entry.idempotencyKey,
      typeof entry.businessDate === 'string'
        ? day(entry.businessDate)
        : entry.businessDate,
      new Date(entry.occurredAt),
      entry.description,
    );
    if (Number(inserted) === 0) {
      this.logger?.info(
        { key: entry.idempotencyKey },
        'finance.ledger.already_booked',
      );
    }
  }

  /**
   * Rule 4: the event's account, else the currency's default. An account that
   * cannot be found, is in another currency, or a currency without a default is
   * a fact the retry cannot fix — alert and DLQ.
   */
  private async accountFor(
    tx: Prisma.TransactionClient,
    accountId: string | null,
    currency: string,
    envelope: EventEnvelope,
  ): Promise<string> {
    if (accountId !== null) {
      const named = await tx.financialAccount.findUnique({
        where: { id: accountId },
        select: { currency: true },
      });
      if (named === null) {
        throw this.poison(envelope, `account ${accountId} does not exist`);
      }
      if (named.currency !== currency) {
        throw this.poison(
          envelope,
          `account ${accountId} is ${named.currency}, the event is ${currency}`,
        );
      }
      return accountId;
    }

    const defaultAccount = await tx.financialAccount.findFirst({
      where: { currency, isDefault: true },
      select: { id: true },
    });
    if (defaultAccount === null) {
      throw this.poison(envelope, `no default account for ${currency}`);
    }
    return defaultAccount.id;
  }

  /** Logs the alert and returns the error that routes the event to the DLQ. */
  private poison(envelope: EventEnvelope, reason: string): PoisonMessageError {
    this.logger?.error(
      {
        eventId: envelope.id,
        type: envelope.type,
        correlationId: envelope.correlationId,
        reason,
      },
      'finance.ledger.missing_account',
    );
    return new PoisonMessageError(`finance ledger: ${reason}`);
  }
}

/** `amount × fxRate`, two decimals, for the events that carry no base amount. */
function baseOf(amount: string, fxRate: string): string {
  return new Decimal(amount)
    .times(new Decimal(fxRate))
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
    .toFixed(2);
}

/** A positive input with the direction of the money applied. */
function signed(amount: string, sign: 1 | -1): string {
  const value = new Decimal(amount);
  return (sign === 1 ? value : value.negated()).toFixed(2);
}

/** A `YYYY-MM-DD` business date as the UTC midnight the `date` column stores. */
function day(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

/**
 * The claim-by-insert of one entry: `ON CONFLICT DO NOTHING` on the entry's
 * idempotency key, because a caught `P2002` would abort the consumer's whole
 * transaction (Postgres 25P02).
 */
const INSERT_ENTRY_SQL = `
  INSERT INTO "ledger_entries" (
    "id", "account_id", "amount", "currency", "fx_rate", "amount_base",
    "entry_type", "source_service", "source_type", "source_id",
    "counterparty_type", "counterparty_id", "counterparty_name",
    "reversal_of_id", "idempotency_key", "business_date", "occurred_at",
    "description"
  ) VALUES (
    $1, $2, $3, $4, $5, $6, $7::"LedgerEntryType", $8, $9, $10,
    $11, $12, $13, $14, $15, $16, $17, $18
  )
  ON CONFLICT ("idempotency_key") DO NOTHING
`;
