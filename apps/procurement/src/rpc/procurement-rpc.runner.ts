import { Inject, Injectable, Optional } from '@nestjs/common';
import { LOGGER } from '@bkdash/common';
import {
  PROCUREMENT_INVOICES_CANCEL_RPC,
  PROCUREMENT_INVOICES_CONFIRM_RPC,
  PROCUREMENT_INVOICES_CREATE_RPC,
  PROCUREMENT_INVOICES_GET_RPC,
  PROCUREMENT_INVOICES_LIST_RPC,
  PROCUREMENT_INVOICES_RETRY_RPC,
  PROCUREMENT_INVOICES_UPDATE_RPC,
  PROCUREMENT_PAYMENTS_CREATE_RPC,
  PROCUREMENT_PAYMENTS_GET_RPC,
  PROCUREMENT_PAYMENTS_LIST_RPC,
  PROCUREMENT_PAYMENTS_VOID_RPC,
  PROCUREMENT_SUPPLIERS_CREATE_RPC,
  PROCUREMENT_SUPPLIERS_DEACTIVATE_RPC,
  PROCUREMENT_SUPPLIERS_GET_RPC,
  PROCUREMENT_SUPPLIERS_LIST_RPC,
  PROCUREMENT_SUPPLIERS_OPENING_BALANCE_RPC,
  PROCUREMENT_SUPPLIERS_OPEN_INVOICES_RPC,
  PROCUREMENT_SUPPLIERS_RECONCILE_RPC,
  PROCUREMENT_SUPPLIERS_STATEMENT_RPC,
  PROCUREMENT_SUPPLIERS_UPDATE_RPC,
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
import { SuppliersService } from '../suppliers/suppliers.service.js';
import {
  InventoryMovementsConsumer,
} from '../consumers/movements.consumer.js';
import { InventoryItemsResolver } from '../purchasing/items-resolver.js';
import { PurchaseInvoicesService } from '../purchasing/purchase-invoices.service.js';
import { SuppliersRpcHandlers } from './supplier-rpc.handlers.js';
import { PurchaseInvoicesRpcHandlers } from './purchase-invoice-rpc.handlers.js';
import { SupplierPaymentsService } from '../payments/supplier-payments.service.js';
import { SupplierPaymentsRpcHandlers } from './supplier-payment-rpc.handlers.js';
import { OpeningBalanceService } from '../reports/opening-balance.service.js';
import { ReconciliationService } from '../reports/reconciliation.service.js';
import { SupplierReportsService } from '../reports/supplier-reports.service.js';
import { SupplierReportsRpcHandlers } from './supplier-reports-rpc.handlers.js';

/** The RabbitMQ URL serving the `procurement.*` queues (optional → brokerless). */
export const PROCUREMENT_RPC_RABBIT_URL = Symbol(
  'bkdash.procurement.rpc.rabbitUrl',
);

/**
 * Runs the procurement service's twenty queues for the lifetime of the app
 * (docs/tasks/m2.md M2.6, M2.7, M2.9 and M2.10): the five supplier queues
 * (create, update, get, list, deactivate), the seven purchase-invoice queues
 * (create, update, confirm, cancel, get, list, retry), the four payment queues
 * (create, void, get, list) and the four report queues (statement, open
 * invoices, opening balance, reconcile), plus the CONFIRM channel feeding the
 * transactional outbox that publishes
 * `procurement.purchase-invoice.confirmed.v1` and `.cancelled.v1`.
 *
 * `inventory.items.resolve` is called over the same channel through an
 * `RpcClient` with Direct Reply-To.
 *
 * A missing broker token makes the runner a no-op — bare boots (the generated
 * e2e, unit tests) stay legitimate, the inventory/M1.4 pattern.
 *
 * The wiring is a {@link MessagingSupervisor} session: a broker restart brings
 * the twenty queues, the reply consumer and the outbox worker back instead of
 * leaving them unbound.
 */
@Injectable()
export class ProcurementRpcRunner {
  private supervisor?: MessagingSupervisor;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(PROCUREMENT_RPC_RABBIT_URL)
    private readonly rabbitUrl?: string,
    @Optional() @Inject(LOGGER) private readonly logger?: PinoLogger,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.rabbitUrl) {
      return; // Brokerless boot.
    }
    const supervisor = new MessagingSupervisor({
      url: this.rabbitUrl,
      scope: 'procurement.rpc',
      ...(this.logger ? { logger: this.logger } : {}),
      session: (connection) => this.open(connection),
    });
    this.supervisor = supervisor;
    await supervisor.start();
  }

  /**
   * Opens the procurement queues, reply consumer, RPC client and outbox worker
   * on one live connection; the supervisor re-runs it after every reconnect.
   */
  private async open(connection: ChannelModel): Promise<MessagingSession> {
    const channel = await connection.createConfirmChannel();
    channel.on('error', (err: Error) => {
      this.logger?.error({ err: err.message }, 'procurement.rpc.channel_error');
    });
    const consumerTags: string[] = [];
    const eventConsumers: EventConsumer[] = [];

    const outbox = new OutboxService();
    const rpcClient = new RpcClient(channel);
    await rpcClient.start();

    const suppliers = new SuppliersRpcHandlers(
      new SuppliersService({ prisma: this.prisma }),
    );
    const invoices = new PurchaseInvoicesRpcHandlers(
      new PurchaseInvoicesService({
        prisma: this.prisma,
        outbox,
        items: new InventoryItemsResolver({ client: rpcClient }),
      }),
    );

    const payments = new SupplierPaymentsRpcHandlers(
      new SupplierPaymentsService({ prisma: this.prisma, outbox }),
    );
    const reconciliation = new ReconciliationService(this.prisma);
    const reports = new SupplierReportsRpcHandlers(
      new SupplierReportsService(this.prisma),
      new OpeningBalanceService(this.prisma),
      reconciliation,
    );

    const server = new RpcServer(channel);
    const queues: Array<
      [string, (raw: unknown, ctx: RpcHandlerContext) => Promise<unknown>]
    > = [
      [PROCUREMENT_SUPPLIERS_CREATE_RPC, (raw) => suppliers.handleCreate(raw)],
      [PROCUREMENT_SUPPLIERS_UPDATE_RPC, (raw) => suppliers.handleUpdate(raw)],
      [PROCUREMENT_SUPPLIERS_GET_RPC, (raw) => suppliers.handleGet(raw)],
      [PROCUREMENT_SUPPLIERS_LIST_RPC, (raw) => suppliers.handleList(raw)],
      [
        PROCUREMENT_SUPPLIERS_DEACTIVATE_RPC,
        (raw) => suppliers.handleDeactivate(raw),
      ],
      [PROCUREMENT_INVOICES_CREATE_RPC, (raw) => invoices.handleCreate(raw)],
      [PROCUREMENT_INVOICES_UPDATE_RPC, (raw) => invoices.handleUpdate(raw)],
      [PROCUREMENT_INVOICES_CONFIRM_RPC, (raw) => invoices.handleConfirm(raw)],
      [PROCUREMENT_INVOICES_CANCEL_RPC, (raw) => invoices.handleCancel(raw)],
      [PROCUREMENT_INVOICES_GET_RPC, (raw) => invoices.handleGet(raw)],
      [PROCUREMENT_INVOICES_LIST_RPC, (raw) => invoices.handleList(raw)],
      [PROCUREMENT_INVOICES_RETRY_RPC, (raw) => invoices.handleRetry(raw)],
      [PROCUREMENT_PAYMENTS_CREATE_RPC, (raw) => payments.handleCreate(raw)],
      [PROCUREMENT_PAYMENTS_VOID_RPC, (raw) => payments.handleVoid(raw)],
      [PROCUREMENT_PAYMENTS_GET_RPC, (raw) => payments.handleGet(raw)],
      [PROCUREMENT_PAYMENTS_LIST_RPC, (raw) => payments.handleList(raw)],
      [
        PROCUREMENT_SUPPLIERS_STATEMENT_RPC,
        (raw) => reports.handleStatement(raw),
      ],
      [
        PROCUREMENT_SUPPLIERS_OPEN_INVOICES_RPC,
        (raw) => reports.handleOpenInvoices(raw),
      ],
      [
        PROCUREMENT_SUPPLIERS_OPENING_BALANCE_RPC,
        (raw) => reports.handleOpeningBalance(raw),
      ],
      [
        PROCUREMENT_SUPPLIERS_RECONCILE_RPC,
        (raw) => reports.handleReconcile(raw),
      ],
    ];
    for (const [name, handler] of queues) {
      consumerTags.push(await server.serve(name, handler));
    }

    // The outbox side: assert the events exchange (idempotent), then publish
    // due rows on a CONFIRM channel — the worker resolves per row only after
    // the broker confirms.
    const eventsChannel = await connection.createConfirmChannel();
    eventsChannel.on('error', (err: Error) => {
      this.logger?.error(
        { err: err.message },
        'procurement.outbox.channel_error',
      );
    });
    // The inventory reply side (M2.8): APPLIED / REJECTED move the invoice's
    // inventoryStatus on `procurement.inventory`.
    await setupTopology(eventsChannel, {
      bindings: [
        {
          consumer: 'procurement',
          producer: 'inventory',
          patterns: [...InventoryMovementsConsumer.patterns],
        },
      ],
    });
    const movementsConsumer = new InventoryMovementsConsumer(channel, {
      client: this.prisma,
    });
    eventConsumers.push(movementsConsumer);
    await movementsConsumer.start();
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
                'procurement.outbox.worker_error',
              );
            },
          }
        : {}),
    });
    outboxWorker.start();

    // The reconciliation job of 06-procurement.md rule 4: a repair of the
    // invoice caches. Off by default; a deployment that wants it sets the
    // interval (the M6 CronJob will call the same RPC). Per session: a
    // reconnect must not stack a second interval on the first.
    let reconcileTimer: NodeJS.Timeout | undefined;
    const reconcileMs = Number(
      process.env.PROCUREMENT_RECONCILE_INTERVAL_MS ?? 0,
    );
    if (Number.isFinite(reconcileMs) && reconcileMs > 0) {
      reconcileTimer = setInterval(() => {
        void reconciliation.reconcile({}).catch((error: unknown) => {
          this.logger?.error(
            { err: error instanceof Error ? error.message : String(error) },
            'procurement.reconcile.error',
          );
        });
      }, reconcileMs);
      reconcileTimer.unref?.();
    }

    this.logger?.info(
      { queues: queues.map(([name]) => name) },
      'procurement.rpc.serving',
    );

    return {
      stop: async () => {
        if (reconcileTimer !== undefined) {
          clearInterval(reconcileTimer);
        }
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
