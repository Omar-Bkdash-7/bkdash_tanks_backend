import { Inject, Injectable, Optional } from '@nestjs/common';
import { CONFIG, LOGGER, type AppConfig } from '@bkdash/common';
import {
  FINANCE_ACCOUNTS_CREATE_RPC,
  FINANCE_ACCOUNTS_GET_RPC,
  FINANCE_ACCOUNTS_LIST_RPC,
  FINANCE_ACCOUNTS_UPDATE_RPC,
  FINANCE_CATEGORIES_CREATE_RPC,
  FINANCE_CATEGORIES_LIST_RPC,
  FINANCE_CATEGORIES_UPDATE_RPC,
  FINANCE_EXPENSES_CREATE_RPC,
  FINANCE_EXPENSES_GET_RPC,
  FINANCE_EXPENSES_LIST_RPC,
  FINANCE_EXPENSES_VOID_RPC,
  FINANCE_EXCHANGE_RATES_CURRENT_RPC,
  FINANCE_EXCHANGE_RATES_HISTORY_RPC,
  FINANCE_EXCHANGE_RATES_SET_RPC,
  FINANCE_METRICS_REBUILD_RPC,
  FINANCE_REPORTS_CASH_FLOW_RPC,
  FINANCE_REPORTS_EXPENSES_RPC,
  FINANCE_REPORTS_PROFIT_LOSS_RPC,
  FINANCE_REPORTS_TANK_COST_RPC,
  FINANCE_TRANSFERS_CREATE_RPC,
  FINANCE_TRANSFERS_GET_RPC,
  FINANCE_TRANSFERS_LIST_RPC,
  FINANCE_TRANSFERS_VOID_RPC,
} from '@bkdash/contracts';
import {
  EventPublisher,
  MessagingSupervisor,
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
import { AccountsService } from '../accounts/accounts.service.js';
import { CategoriesService } from '../categories/categories.service.js';
import { ExpensesService } from '../expenses/expenses.service.js';
import { RatesService } from '../rates/rates.service.js';
import { ReportsService } from '../reports/reports.service.js';
import { TransfersService } from '../transfers/transfers.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  FINANCE_HR_DLQ,
  FINANCE_HR_QUEUE,
  FINANCE_INVENTORY_DLQ,
  FINANCE_INVENTORY_QUEUE,
  FINANCE_PROCUREMENT_DLQ,
  FINANCE_PROCUREMENT_QUEUE,
  FINANCE_PRODUCTION_DLQ,
  FINANCE_PRODUCTION_QUEUE,
  FINANCE_SALES_DLQ,
  FINANCE_SALES_QUEUE,
  FinanceEventsConsumer,
} from '../events/finance-events.consumer.js';
import { FINANCE_LEDGER_BINDINGS } from '../events/finance-bindings.js';
import { MetricsService } from '../metrics/metrics.service.js';
import { FinanceRpcHandlers } from './finance-rpc.handlers.js';
import { RatesTransfersRpcHandlers } from './rates-transfers-rpc.handlers.js';

/** The RabbitMQ URL serving the `finance.*` queues (optional → brokerless). */
export const FINANCE_RPC_RABBIT_URL = Symbol('bkdash.finance.rpc.rabbitUrl');

/**
 * Runs the finance service's queues for the lifetime of the app (M5.5):
 * `finance.accounts.*`, `finance.categories.*` and `finance.expenses.*`.
 *
 * The wiring is a {@link MessagingSupervisor} session, so a broker restart
 * rebuilds the queues instead of leaving them without a consumer. finance
 * publishes nothing in M5.5 (exchange rates arrive with M5.6), so there is no
 * outbox worker here yet.
 *
 * A missing broker token makes the runner a no-op — bare boots (the generated
 * e2e, unit tests) stay legitimate, the M1.4 pattern.
 */
@Injectable()
export class FinanceRpcRunner {
  private supervisor?: MessagingSupervisor;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(FINANCE_RPC_RABBIT_URL)
    private readonly rabbitUrl?: string,
    @Optional() @Inject(LOGGER) private readonly logger?: PinoLogger,
    @Optional() @Inject(CONFIG) private readonly config?: AppConfig,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.rabbitUrl) {
      return; // Brokerless boot.
    }
    const supervisor = new MessagingSupervisor({
      url: this.rabbitUrl,
      scope: 'finance.rpc',
      ...(this.logger ? { logger: this.logger } : {}),
      session: (connection) => this.open(connection),
    });
    this.supervisor = supervisor;
    await supervisor.start();
  }

  /** Opens the finance queues on one live connection. */
  private async open(connection: ChannelModel): Promise<MessagingSession> {
    const channel = await connection.createChannel();
    channel.on('error', (err: Error) => {
      this.logger?.error({ err: err.message }, 'finance.rpc.channel_error');
    });

    const baseCurrency = this.config?.baseCurrency ?? 'SYP';
    const outbox = new OutboxService();

    const handlers = new FinanceRpcHandlers(
      new AccountsService(this.prisma),
      new CategoriesService(this.prisma),
      new ExpensesService(this.prisma),
      new MetricsService(this.prisma),
      new ReportsService(this.prisma, { baseCurrency }),
    );
    const rated = new RatesTransfersRpcHandlers(
      new RatesService(this.prisma, { baseCurrency, outbox }),
      new TransfersService(this.prisma, { baseCurrency }),
    );

    const server = new RpcServer(channel);
    const queues: Array<
      [string, (raw: unknown, ctx: RpcHandlerContext) => Promise<unknown>]
    > = [
      [FINANCE_ACCOUNTS_CREATE_RPC, (raw) => handlers.handleAccountCreate(raw)],
      [FINANCE_ACCOUNTS_UPDATE_RPC, (raw) => handlers.handleAccountUpdate(raw)],
      [FINANCE_ACCOUNTS_GET_RPC, (raw) => handlers.handleAccountGet(raw)],
      [FINANCE_ACCOUNTS_LIST_RPC, (raw) => handlers.handleAccountList(raw)],
      [FINANCE_CATEGORIES_CREATE_RPC, (raw) => handlers.handleCategoryCreate(raw)],
      [FINANCE_CATEGORIES_UPDATE_RPC, (raw) => handlers.handleCategoryUpdate(raw)],
      [FINANCE_CATEGORIES_LIST_RPC, (raw) => handlers.handleCategoryList(raw)],
      [FINANCE_EXPENSES_CREATE_RPC, (raw) => handlers.handleExpenseCreate(raw)],
      [FINANCE_EXPENSES_VOID_RPC, (raw) => handlers.handleExpenseVoid(raw)],
      [FINANCE_EXPENSES_GET_RPC, (raw) => handlers.handleExpenseGet(raw)],
      [FINANCE_EXPENSES_LIST_RPC, (raw) => handlers.handleExpenseList(raw)],
      [FINANCE_EXCHANGE_RATES_SET_RPC, (raw) => rated.handleRateSet(raw)],
      [FINANCE_EXCHANGE_RATES_CURRENT_RPC, (raw) => rated.handleRatesCurrent(raw)],
      [FINANCE_EXCHANGE_RATES_HISTORY_RPC, (raw) => rated.handleRatesHistory(raw)],
      [FINANCE_TRANSFERS_CREATE_RPC, (raw) => rated.handleTransferCreate(raw)],
      [FINANCE_TRANSFERS_VOID_RPC, (raw) => rated.handleTransferVoid(raw)],
      [FINANCE_TRANSFERS_GET_RPC, (raw) => rated.handleTransferGet(raw)],
      [FINANCE_TRANSFERS_LIST_RPC, (raw) => rated.handleTransferList(raw)],
      // M5.8: the projection rebuilt from its journal, for consistency checks.
      [FINANCE_METRICS_REBUILD_RPC, (raw) => handlers.handleMetricsRebuild(raw)],
      // M5.9.1: the period reports.
      [FINANCE_REPORTS_PROFIT_LOSS_RPC, (raw) => handlers.handleProfitLoss(raw)],
      [FINANCE_REPORTS_CASH_FLOW_RPC, (raw) => handlers.handleCashFlow(raw)],
      [
        FINANCE_REPORTS_EXPENSES_RPC,
        (raw) => handlers.handleExpenseReport(raw),
      ],
      [FINANCE_REPORTS_TANK_COST_RPC, (raw) => handlers.handleTankCost(raw)],
    ];

    const consumerTags: string[] = [];
    for (const [name, handler] of queues) {
      consumerTags.push(await server.serve(name, handler));
    }

    // The events side (M5.6): a new exchange rate writes its outbox row inside
    // the business transaction, and this worker publishes it on a CONFIRM
    // channel so the row resolves only after the broker confirms it.
    const eventsChannel = await connection.createConfirmChannel();
    eventsChannel.on('error', (err: Error) => {
      this.logger?.error({ err: err.message }, 'finance.events.channel_error');
    });
    await setupTopology(eventsChannel, { bindings: [] });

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
                'finance.outbox.worker_error',
              );
            },
          }
        : {}),
    });
    outboxWorker.start();

    // M5.7: one consumer per producer (a queue per pair, 12-events.md), so a
    // backlog of payments never delays wages. The topology is asserted once;
    // each consumer gets its own channel so its prefetch is its own.
    const ledgerBindings = FINANCE_LEDGER_BINDINGS;
    const ledgerTargets = [
      { queue: FINANCE_SALES_QUEUE, dlq: FINANCE_SALES_DLQ },
      { queue: FINANCE_PROCUREMENT_QUEUE, dlq: FINANCE_PROCUREMENT_DLQ },
      { queue: FINANCE_HR_QUEUE, dlq: FINANCE_HR_DLQ },
      { queue: FINANCE_PRODUCTION_QUEUE, dlq: FINANCE_PRODUCTION_DLQ },
      { queue: FINANCE_INVENTORY_QUEUE, dlq: FINANCE_INVENTORY_DLQ },
    ];
    const ledgerConsumers: Array<{
      channel: Awaited<ReturnType<typeof connection.createConfirmChannel>>;
      consumer: FinanceEventsConsumer;
    }> = [];
    for (const [index, target] of ledgerTargets.entries()) {
      const ledgerChannel = await connection.createConfirmChannel();
      ledgerChannel.on('error', (err: Error) => {
        this.logger?.error(
          { err: err.message, queue: target.queue },
          'finance.ledger.channel_error',
        );
      });
      if (index === 0) {
        await setupTopology(ledgerChannel, { bindings: ledgerBindings });
      }
      const ledger = new FinanceEventsConsumer(ledgerChannel, {
        client: this.prisma,
        queue: target.queue,
        dlq: target.dlq,
        baseCurrency,
        ...(this.logger ? { logger: this.logger } : {}),
      });
      ledgerConsumers.push({ channel: ledgerChannel, consumer: ledger });
      await ledger.start();
    }

    this.logger?.info(
      { queues: ledgerTargets.map((target) => target.queue) },
      'finance.ledger.consuming',
    );

    this.logger?.info(
      { queues: queues.map(([name]) => name) },
      'finance.rpc.serving',
    );

    return {
      stop: async () => {
        for (const tag of consumerTags) {
          await channel.cancel(tag).catch(() => undefined);
        }
        // Cancel first, then let the requests and the ledger events already
        // delivered finish their transactions — before the outbox stops and
        // the channels close (M6.2).
        await server.drain().catch(() => undefined);
        for (const ledger of ledgerConsumers) {
          await ledger.consumer.stop().catch(() => undefined);
        }
        await outboxWorker.stop().catch(() => undefined);
        for (const ledger of ledgerConsumers) {
          await Promise.race([
            ledger.channel.close().catch(() => undefined),
            new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
          ]);
        }
        // A channel killed by the broker never settles its close promise — cap
        // it (the M1.3 transport lesson).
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
