import { Inject, Injectable, Optional } from '@nestjs/common';
import { LOGGER } from '@bkdash/common';
import {
  AUTH_USER_DELETED_EVENT,
  AUTH_USER_REGISTERED_EVENT,
  AUTH_USER_STATUS_CHANGED_EVENT,
  SALES_CASH_SALES_CREATE_RPC,
  SALES_CUSTOMERS_APPROVE_RPC,
  SALES_CATALOG_ITEMS_RPC,
  SALES_CUSTOMERS_CREATE_RPC,
  SALES_CUSTOMERS_DELETION_CHECK_RPC,
  SALES_CUSTOMERS_GET_RPC,
  SALES_CUSTOMERS_ME_RPC,
  SALES_CUSTOMERS_LIST_RPC,
  SALES_CUSTOMERS_AGING_RPC,
  SALES_CUSTOMERS_EXPOSURE_RPC,
  SALES_CUSTOMERS_MERGE_RPC,
  SALES_CUSTOMERS_OPENING_BALANCE_RPC,
  SALES_CUSTOMERS_STATEMENT_RPC,
  SALES_CUSTOMERS_UPDATE_RPC,
  SALES_INVOICES_CANCEL_RPC,
  SALES_INVOICES_CONFIRM_RPC,
  SALES_INVOICES_CREATE_RPC,
  SALES_INVOICES_GET_RPC,
  SALES_INVOICES_LIST_RPC,
  SALES_INVOICES_MONITOR_RPC,
  SALES_INVOICES_RECONCILE_RPC,
  SALES_ORDERS_CANCEL_RPC,
  SALES_ORDERS_CONFIRM_RPC,
  SALES_ORDERS_CREATE_RPC,
  SALES_ORDERS_GET_RPC,
  SALES_ORDERS_LIST_RPC,
  SALES_ORDERS_REJECT_RPC,
  SALES_PAYMENTS_CREATE_RPC,
  SALES_PAYMENTS_GET_RPC,
  SALES_PAYMENTS_LIST_RPC,
  SALES_PAYMENTS_VOID_RPC,
  SALES_PRICE_LISTS_CREATE_RPC,
  SALES_PRICE_LISTS_GET_RPC,
  SALES_PRICE_LISTS_LIST_RPC,
  SALES_PRICE_LISTS_REMOVE_ITEM_RPC,
  SALES_PRICE_LISTS_UPDATE_RPC,
  SALES_PRICE_LISTS_UPSERT_ITEM_RPC,
  SALES_RETURNS_CREATE_RPC,
  SALES_RETURNS_GET_RPC,
  SALES_RETURNS_LIST_RPC,
  SALES_RETURNS_RETRY_RPC,
  SALES_RETURNS_MONITOR_RPC,
} from '@bkdash/contracts';
import {
  EventPublisher,
  type EventConsumer,
  MessagingSupervisor,
  RpcClient,
  RpcServer,
  setupTopology,
  type MessagingSession,
  type RpcHandlerContext,
} from '@bkdash/messaging';
import {
  OutboxService,
  OutboxWorker,
  PostgresOutboxWakeup,
} from '@bkdash/outbox';
import type { ChannelModel } from 'amqplib';
import type { Logger as PinoLogger } from 'pino';
import { PrismaService } from '../prisma/prisma.service.js';
import { CustomerService } from '../customers/customer.service.js';
import { PriceListService } from '../pricing/price-lists.service.js';
import { InventoryPriceItemsResolver } from '../pricing/items-resolver.js';
import { InventoryOrderItemsResolver } from '../pricing/order-items-resolver.js';
import { OrderService } from '../orders/order.service.js';
import { InvoiceService } from '../invoices/invoice.service.js';
import { InvoiceSagaService } from '../invoices/invoice-saga.service.js';
import { CustomerPaymentsService } from '../payments/customer-payments.service.js';
import { CashSaleService } from '../payments/cash-sale.service.js';
import { ReturnService } from '../returns/return.service.js';
import { CustomerReportsService } from '../reports/customer-reports.service.js';
import { OpeningBalanceService } from '../reports/opening-balance.service.js';
import { ReconciliationService } from '../reports/reconciliation.service.js';
import { OrderRpcHandlers } from './order-rpc.handlers.js';
import { InvoiceRpcHandlers } from './invoice-rpc.handlers.js';
import { PaymentRpcHandlers } from './payment-rpc.handlers.js';
import { AuthEventsConsumer } from '../consumers/auth-events.consumer.js';
import { CustomerRpcHandlers } from './customer-rpc.handlers.js';
import { CatalogRpcHandlers } from './catalog-rpc.handlers.js';
import { CatalogService } from '../pricing/catalog.service.js';
import { PriceListRpcHandlers } from './price-list-rpc.handlers.js';
import { ReturnRpcHandlers } from './return-rpc.handlers.js';
import { ReportRpcHandlers } from './report-rpc.handlers.js';
import { InventoryEventsConsumer } from '../consumers/inventory-events.consumer.js';

/** The RabbitMQ URL serving the `sales.*` queues (optional → brokerless). */
export const SALES_RPC_RABBIT_URL = Symbol('bkdash.sales.rpc.rabbitUrl');

/** `FACTORY_TIMEZONE` from the validated env (the order-date calendar). */
export const SALES_FACTORY_TIMEZONE = Symbol('bkdash.sales.factoryTimezone');

/**
 * Runs the sales service's queues for the lifetime of the app:
 *
 * - customers (M4.2): create, update, get, list;
 * - accounts (M4.3): approve a self-registered customer, merge it into an
 *   existing one;
 * - price lists (M4.2): create, update, get, list, item upsert and item
 *   removal;
 * - orders (M4.4): create, get, list, confirm, cancel and reject;
 * - invoices (M4.6): create direct or from an order, get, list and confirm
 *   (the confirm is idempotent and starts the inventory saga), plus the
 *   stuck-invoice monitor (M4.7.2) that republishes a submission nobody
 *   answered;
 * - payments (M4.8): record a receipt with automatic or manual allocation,
 *   void it with a reversing entry, read and list them, and the counter sale
 *   that writes the invoice and its full payment under one key;
 * - returns (M4.9): confirm one against a confirmed invoice, read and list
 *   them, republish the restock of a return inventory refused (M4.9.1), and
 *   the monitor (M4.9.3) that asks again about a return nobody answered.
 *
 * Pricing calls `inventory.items.resolve` over the same channel through an
 * `RpcClient` with Direct Reply-To, so a price row's SKU and name are
 * inventory's, not the caller's. On the events side the service consumes
 * `inventory.item.changed` (the snapshot refresh), inventory's
 * `reservation-applied` / `reservation-rejected` answers (the order's
 * `reservationStatus`, M4.5), inventory's `movements-applied` / `-rejected`
 * for an invoice (the saga's end: costs, CONFIRMED/REJECTED and the ledger
 * entry, M4.7.2) and auth's `user.registered` /
 * `user.status-changed` (the account link, M4.3), and
 * publishes `sales.customer.approved` through the transactional outbox — its
 * first event, so the outbox worker joins the runner here — and, since M4.4,
 * `sales.order.requested`, `confirmed` and `cancelled` from the same worker.
 *
 * A missing broker token makes the runner a no-op — bare boots (the generated
 * e2e and unit tests) stay legitimate, the inventory/M1.4 pattern.
 *
 * The wiring is a {@link MessagingSupervisor} session, so a broker restart
 * restores the forty-odd queues, the consumers and the outbox worker instead
 * of leaving them silently unbound.
 */
@Injectable()
export class SalesRpcRunner {
  private supervisor?: MessagingSupervisor;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(SALES_RPC_RABBIT_URL)
    private readonly rabbitUrl?: string,
    @Optional() @Inject(SALES_FACTORY_TIMEZONE)
    private readonly timeZone?: string,
    @Optional() @Inject(LOGGER) private readonly logger?: PinoLogger,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.rabbitUrl) {
      return; // Brokerless boot.
    }
    // An order without a date takes the factory's calendar day; booting
    // without the configured time zone would mean guessing it.
    if (!this.timeZone) {
      throw new Error('sales: FACTORY_TIMEZONE is not configured');
    }
    const supervisor = new MessagingSupervisor({
      url: this.rabbitUrl,
      scope: 'sales.rpc',
      ...(this.logger ? { logger: this.logger } : {}),
      session: (connection) => this.open(connection),
    });
    this.supervisor = supervisor;
    await supervisor.start();
  }

  /**
   * Opens the sales queues, consumers, RPC client and outbox worker on one
   * live connection; the supervisor re-runs it after every reconnect.
   */
  private async open(connection: ChannelModel): Promise<MessagingSession> {
    // Checked again here: a reconnect must not build handlers that would
    // silently fall back to UTC when dating an order.
    const timeZone = this.timeZone;
    if (!timeZone) {
      throw new Error('sales: FACTORY_TIMEZONE is not configured');
    }
    const channel = await connection.createConfirmChannel();
    channel.on('error', (err: Error) => {
      this.logger?.error({ err: err.message }, 'sales.rpc.channel_error');
    });
    const consumerTags: string[] = [];
    const eventConsumers: EventConsumer[] = [];

    const rpcClient = new RpcClient(channel);
    await rpcClient.start();
    const items = new InventoryPriceItemsResolver({ client: rpcClient });

    const outbox = new OutboxService();
    const customers = new CustomerRpcHandlers(
      new CustomerService({ prisma: this.prisma, outbox }),
    );
    const catalog = new CatalogRpcHandlers(
      new CatalogService({ prisma: this.prisma }),
    );
    const priceLists = new PriceListRpcHandlers(
      new PriceListService({ prisma: this.prisma, items }),
    );
    const orderItems = new InventoryOrderItemsResolver({ client: rpcClient });
    const orders = new OrderRpcHandlers(
      new OrderService({
        prisma: this.prisma,
        outbox,
        items: orderItems,
        timeZone,
      }),
    );
    const saga = new InvoiceSagaService({ prisma: this.prisma, outbox });
    const invoiceService = new InvoiceService({
      prisma: this.prisma,
      outbox,
      items: orderItems,
      timeZone,
    });
    const invoices = new InvoiceRpcHandlers(invoiceService, saga);
    const payments = new CustomerPaymentsService({
      prisma: this.prisma,
      outbox,
      timeZone,
    });
    const paymentHandlers = new PaymentRpcHandlers(
      payments,
      new CashSaleService({
        prisma: this.prisma,
        invoices: invoiceService,
        payments,
      }),
    );
    const returns = new ReturnRpcHandlers(
      new ReturnService({ prisma: this.prisma, outbox, timeZone }),
    );
    const reports = new ReportRpcHandlers(
      new CustomerReportsService(this.prisma),
      new OpeningBalanceService(this.prisma),
      new ReconciliationService(this.prisma),
    );

    const server = new RpcServer(channel);
    const queues: Array<
      [string, (raw: unknown, ctx: RpcHandlerContext) => Promise<unknown>]
    > = [
      [SALES_CUSTOMERS_CREATE_RPC, (raw) => customers.handleCreate(raw)],
      [SALES_CUSTOMERS_UPDATE_RPC, (raw) => customers.handleUpdate(raw)],
      [SALES_CUSTOMERS_GET_RPC, (raw) => customers.handleGet(raw)],
      [SALES_CUSTOMERS_LIST_RPC, (raw) => customers.handleList(raw)],
      [SALES_CUSTOMERS_APPROVE_RPC, (raw) => customers.handleApprove(raw)],
      [SALES_CUSTOMERS_MERGE_RPC, (raw) => customers.handleMerge(raw)],
      [SALES_CUSTOMERS_ME_RPC, (raw) => customers.handleMe(raw)],
      [SALES_CUSTOMERS_DELETION_CHECK_RPC, (raw) => customers.handleDeletionCheck(raw)],
      [SALES_CATALOG_ITEMS_RPC, (raw) => catalog.handleItems(raw)],
      [SALES_ORDERS_CREATE_RPC, (raw) => orders.handleCreate(raw)],
      [SALES_ORDERS_GET_RPC, (raw) => orders.handleGet(raw)],
      [SALES_ORDERS_LIST_RPC, (raw) => orders.handleList(raw)],
      [SALES_ORDERS_CONFIRM_RPC, (raw) => orders.handleConfirm(raw)],
      [SALES_ORDERS_CANCEL_RPC, (raw) => orders.handleCancel(raw)],
      [SALES_ORDERS_REJECT_RPC, (raw) => orders.handleReject(raw)],
      [SALES_INVOICES_CREATE_RPC, (raw) => invoices.handleCreate(raw)],
      [SALES_INVOICES_GET_RPC, (raw) => invoices.handleGet(raw)],
      [SALES_INVOICES_LIST_RPC, (raw) => invoices.handleList(raw)],
      [SALES_INVOICES_CONFIRM_RPC, (raw) => invoices.handleConfirm(raw)],
      [SALES_INVOICES_MONITOR_RPC, (raw) => invoices.handleMonitor(raw)],
      [SALES_INVOICES_CANCEL_RPC, (raw) => invoices.handleCancel(raw)],
      [SALES_RETURNS_CREATE_RPC, (raw) => returns.handleCreate(raw)],
      [SALES_RETURNS_GET_RPC, (raw) => returns.handleGet(raw)],
      [SALES_RETURNS_LIST_RPC, (raw) => returns.handleList(raw)],
      [SALES_RETURNS_RETRY_RPC, (raw) => returns.handleRetry(raw)],
      [SALES_RETURNS_MONITOR_RPC, (raw) => returns.handleMonitor(raw)],
      [SALES_CUSTOMERS_STATEMENT_RPC, (raw) => reports.handleStatement(raw)],
      [SALES_CUSTOMERS_AGING_RPC, (raw) => reports.handleAging(raw)],
      [SALES_CUSTOMERS_EXPOSURE_RPC, (raw) => reports.handleExposure(raw)],
      [
        SALES_CUSTOMERS_OPENING_BALANCE_RPC,
        (raw) => reports.handleOpeningBalance(raw),
      ],
      [SALES_INVOICES_RECONCILE_RPC, (raw) => reports.handleReconcile(raw)],
      [SALES_PAYMENTS_CREATE_RPC, (raw) => paymentHandlers.handleCreate(raw)],
      [SALES_PAYMENTS_VOID_RPC, (raw) => paymentHandlers.handleVoid(raw)],
      [SALES_PAYMENTS_GET_RPC, (raw) => paymentHandlers.handleGet(raw)],
      [SALES_PAYMENTS_LIST_RPC, (raw) => paymentHandlers.handleList(raw)],
      [
        SALES_CASH_SALES_CREATE_RPC,
        (raw) => paymentHandlers.handleCashSale(raw),
      ],
      [SALES_PRICE_LISTS_CREATE_RPC, (raw) => priceLists.handleCreate(raw)],
      [SALES_PRICE_LISTS_UPDATE_RPC, (raw) => priceLists.handleUpdate(raw)],
      [SALES_PRICE_LISTS_GET_RPC, (raw) => priceLists.handleGet(raw)],
      [SALES_PRICE_LISTS_LIST_RPC, (raw) => priceLists.handleList(raw)],
      [
        SALES_PRICE_LISTS_UPSERT_ITEM_RPC,
        (raw) => priceLists.handleUpsertItem(raw),
      ],
      [
        SALES_PRICE_LISTS_REMOVE_ITEM_RPC,
        (raw) => priceLists.handleRemoveItem(raw),
      ],
    ];
    for (const [name, handler] of queues) {
      consumerTags.push(await server.serve(name, handler));
    }

    // The events side: assert the exchange and both consumer bindings, then
    // publish due outbox rows on a CONFIRM channel so a row resolves only
    // after the broker confirms it.
    const eventsChannel = await connection.createConfirmChannel();
    eventsChannel.on('error', (err: Error) => {
      this.logger?.error({ err: err.message }, 'sales.events.channel_error');
    });
    await setupTopology(eventsChannel, {
      bindings: [
        {
          consumer: 'sales',
          producer: 'inventory',
          patterns: [...InventoryEventsConsumer.patterns],
        },
        {
          consumer: 'sales',
          producer: 'auth',
          patterns: [
            AUTH_USER_REGISTERED_EVENT,
            AUTH_USER_STATUS_CHANGED_EVENT,
            AUTH_USER_DELETED_EVENT,
          ],
        },
      ],
    });
    const inventoryEvents = new InventoryEventsConsumer(channel, {
      client: this.prisma,
      outbox,
      saga,
    });
    const authEvents = new AuthEventsConsumer(channel, {
      client: this.prisma,
    });
    eventConsumers.push(inventoryEvents);
    await inventoryEvents.start();
    eventConsumers.push(authEvents);
    await authEvents.start();

    const publisher = new EventPublisher({ channel: eventsChannel });
    const wakeup = this.prisma.connectionString
      ? new PostgresOutboxWakeup({ url: this.prisma.connectionString })
      : undefined;
    const outboxWorker = new OutboxWorker({
      client: this.prisma,
      publisher,
      ...(wakeup ? { wakeup } : {}),
      ...(this.logger
        ? {
            onError: (error: unknown) => {
              this.logger?.error(
                {
                  err: error instanceof Error ? error.message : String(error),
                },
                'sales.outbox.worker_error',
              );
            },
          }
        : {}),
    });
    outboxWorker.start();

    this.logger?.info(
      { queues: queues.map(([name]) => name) },
      'sales.rpc.serving',
    );

    return {
      stop: async () => {
        for (const tag of consumerTags) {
          await channel.cancel(tag).catch(() => undefined);
        }
        // Cancel first, then let the requests and the events already
        // delivered finish their transactions — before the outbox stops and
        // the channels close (M6.2).
        await server.drain().catch(() => undefined);
        await Promise.all(eventConsumers.map((consumer) => consumer.stop()));
        await outboxWorker.stop().catch(() => undefined);
        await rpcClient.stop().catch(() => undefined);
        // A channel killed by the broker never settles its close promise —
        // cap it (the M1.3 transport lesson).
        await Promise.race([
          channel.close().catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
        ]);
        await eventsChannel.close().catch(() => undefined);
      },
    };
  }

  async onApplicationShutdown(): Promise<void> {
    await this.supervisor?.stop().catch(() => undefined);
    this.supervisor = undefined;
  }
}
