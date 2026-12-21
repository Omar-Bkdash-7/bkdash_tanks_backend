import { Inject, Injectable, Optional } from '@nestjs/common';
import { LOGGER } from '@bkdash/common';
import {
  PRODUCTION_BOMS_ACTIVATE_RPC,
  PRODUCTION_BOMS_CREATE_RPC,
  PRODUCTION_BOMS_GET_RPC,
  PRODUCTION_BOMS_LIST_RPC,
  PRODUCTION_BOMS_UPDATE_RPC,
  PRODUCTION_EQUIPMENT_CREATE_RPC,
  PRODUCTION_EQUIPMENT_GET_RPC,
  PRODUCTION_EQUIPMENT_LIST_RPC,
  PRODUCTION_EQUIPMENT_UPDATE_RPC,
  PRODUCTION_FUEL_CREATE_RPC,
  PRODUCTION_FUEL_GET_RPC,
  PRODUCTION_FUEL_LIST_RPC,
  PRODUCTION_FUEL_VOID_RPC,
  PRODUCTION_REPORTS_FUEL_RPC,
  PRODUCTION_REPORTS_OUTPUT_RPC,
  PRODUCTION_REPORTS_WASTE_RPC,
  PRODUCTION_RUNS_CANCEL_RPC,
  PRODUCTION_RUNS_COMPLETE_RPC,
  PRODUCTION_RUNS_CREATE_RPC,
  PRODUCTION_RUNS_GET_RPC,
  PRODUCTION_RUNS_LIST_RPC,
  PRODUCTION_RUNS_RESEND_RPC,
  PRODUCTION_RUNS_REVERSE_RPC,
  PRODUCTION_RUNS_START_RPC,
  PRODUCTION_RUNS_UPDATE_RPC,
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
import { EquipmentService } from '../equipment/equipment.service.js';
import { BomService } from '../boms/bom.service.js';
import { InventoryItemsResolver } from '../boms/items-resolver.js';
import { RunService } from '../runs/run.service.js';
import { FuelService } from '../fuel/fuel.service.js';
import { ProductionReportsService } from '../reports/production-reports.service.js';
import { InventoryRepliesConsumer } from '../consumers/inventory-replies.consumer.js';
import { EquipmentRpcHandlers } from './equipment-rpc.handlers.js';
import { BomRpcHandlers } from './bom-rpc.handlers.js';
import { RunRpcHandlers } from './run-rpc.handlers.js';
import { FuelRpcHandlers } from './fuel-rpc.handlers.js';
import { ReportsRpcHandlers } from './reports-rpc.handlers.js';

/** The RabbitMQ URL serving the `production.*` queues (optional → brokerless). */
export const PRODUCTION_RPC_RABBIT_URL = Symbol(
  'bkdash.production.rpc.rabbitUrl',
);

/**
 * Runs the production service's queues for the lifetime of the app:
 *
 * - equipment (M3.1): create, update, get, list;
 * - recipes (M3.2): create, update, activate, get, list;
 * - runs (M3.3): create, update, start, complete, cancel, get, list;
 * - run replies (M3.5): re-send a rejected run, reverse a completed one;
 * - fuel logs (M3.6): create, void, get, list;
 * - reports (M3.7): material waste, production per item, fuel per equipment.
 *
 * Recipe entry and run planning call `inventory.items.resolve` over the same
 * channel through an `RpcClient` with Direct Reply-To, so the snapshots and
 * the finished product's unit are inventory's, not guesses. The events
 * channel carries the transactional outbox that publishes
 * `production.run.completed.v1` (M3.3); M3.5 adds the replies and M3.6 the
 * fuel logs — all of them join this runner the way procurement's queues
 * joined its own.
 *
 * A missing broker token makes the runner a no-op — bare boots (the generated
 * e2e, unit tests) stay legitimate, the inventory/M1.4 pattern.
 *
 * The wiring is a {@link MessagingSupervisor} session, so a broker restart
 * rebuilds the queues, the RPC client and the outbox worker.
 */
@Injectable()
export class ProductionRpcRunner {
  private supervisor?: MessagingSupervisor;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(PRODUCTION_RPC_RABBIT_URL)
    private readonly rabbitUrl?: string,
    @Optional() @Inject(LOGGER) private readonly logger?: PinoLogger,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.rabbitUrl) {
      return; // Brokerless boot.
    }
    const supervisor = new MessagingSupervisor({
      url: this.rabbitUrl,
      scope: 'production.rpc',
      ...(this.logger ? { logger: this.logger } : {}),
      session: (connection) => this.open(connection),
    });
    this.supervisor = supervisor;
    await supervisor.start();
  }

  /**
   * Opens the production queues, RPC client and outbox worker on one live
   * connection; the supervisor re-runs it after every reconnect.
   */
  private async open(connection: ChannelModel): Promise<MessagingSession> {
    const channel = await connection.createConfirmChannel();
    channel.on('error', (err: Error) => {
      this.logger?.error({ err: err.message }, 'production.rpc.channel_error');
    });
    const consumerTags: string[] = [];
    const eventConsumers: EventConsumer[] = [];

    const rpcClient = new RpcClient(channel);
    await rpcClient.start();

    const equipment = new EquipmentRpcHandlers(
      new EquipmentService({ prisma: this.prisma }),
    );
    const items = new InventoryItemsResolver({ client: rpcClient });
    const boms = new BomRpcHandlers(
      new BomService({ prisma: this.prisma, items }),
    );
    const outbox = new OutboxService();
    const runs = new RunRpcHandlers(
      new RunService({ prisma: this.prisma, outbox, items }),
    );
    const fuel = new FuelRpcHandlers(
      new FuelService({ prisma: this.prisma, outbox, items }),
    );
    const reports = new ReportsRpcHandlers(
      new ProductionReportsService(this.prisma),
    );

    const server = new RpcServer(channel);
    const queues: Array<
      [string, (raw: unknown, ctx: RpcHandlerContext) => Promise<unknown>]
    > = [
      [
        PRODUCTION_EQUIPMENT_CREATE_RPC,
        (raw) => equipment.handleCreate(raw),
      ],
      [
        PRODUCTION_EQUIPMENT_UPDATE_RPC,
        (raw) => equipment.handleUpdate(raw),
      ],
      [PRODUCTION_EQUIPMENT_GET_RPC, (raw) => equipment.handleGet(raw)],
      [PRODUCTION_EQUIPMENT_LIST_RPC, (raw) => equipment.handleList(raw)],
      [PRODUCTION_BOMS_CREATE_RPC, (raw) => boms.handleCreate(raw)],
      [PRODUCTION_BOMS_UPDATE_RPC, (raw) => boms.handleUpdate(raw)],
      [PRODUCTION_BOMS_ACTIVATE_RPC, (raw) => boms.handleActivate(raw)],
      [PRODUCTION_BOMS_GET_RPC, (raw) => boms.handleGet(raw)],
      [PRODUCTION_BOMS_LIST_RPC, (raw) => boms.handleList(raw)],
      [PRODUCTION_RUNS_CREATE_RPC, (raw) => runs.handleCreate(raw)],
      [PRODUCTION_RUNS_UPDATE_RPC, (raw) => runs.handleUpdate(raw)],
      [PRODUCTION_RUNS_START_RPC, (raw) => runs.handleStart(raw)],
      [PRODUCTION_RUNS_COMPLETE_RPC, (raw) => runs.handleComplete(raw)],
      [PRODUCTION_RUNS_CANCEL_RPC, (raw) => runs.handleCancel(raw)],
      [PRODUCTION_RUNS_GET_RPC, (raw) => runs.handleGet(raw)],
      [PRODUCTION_RUNS_LIST_RPC, (raw) => runs.handleList(raw)],
      [PRODUCTION_RUNS_RESEND_RPC, (raw) => runs.handleResend(raw)],
      [PRODUCTION_RUNS_REVERSE_RPC, (raw) => runs.handleReverse(raw)],
      [PRODUCTION_FUEL_CREATE_RPC, (raw) => fuel.handleCreate(raw)],
      [PRODUCTION_FUEL_VOID_RPC, (raw) => fuel.handleVoid(raw)],
      [PRODUCTION_FUEL_GET_RPC, (raw) => fuel.handleGet(raw)],
      [PRODUCTION_FUEL_LIST_RPC, (raw) => fuel.handleList(raw)],
      [PRODUCTION_REPORTS_WASTE_RPC, (raw) => reports.handleWaste(raw)],
      [PRODUCTION_REPORTS_OUTPUT_RPC, (raw) => reports.handleOutput(raw)],
      [PRODUCTION_REPORTS_FUEL_RPC, (raw) => reports.handleFuel(raw)],
    ];
    for (const [name, handler] of queues) {
      consumerTags.push(await server.serve(name, handler));
    }

    // The events side: assert the exchange (idempotent), then publish due
    // outbox rows on a CONFIRM channel — a row resolves only after the broker
    // confirms it. Production binds no consumer queue yet (M3.5).
    const eventsChannel = await connection.createConfirmChannel();
    eventsChannel.on('error', (err: Error) => {
      this.logger?.error(
        { err: err.message },
        'production.outbox.channel_error',
      );
    });
    // The inventory replies (M3.5) land on `production.inventory`; the
    // consumer writes the run's sync status and the costs the ledger used.
    await setupTopology(eventsChannel, {
      bindings: [
        {
          consumer: 'production',
          producer: 'inventory',
          patterns: [...InventoryRepliesConsumer.patterns],
        },
      ],
    });
    const repliesConsumer = new InventoryRepliesConsumer(channel, {
      client: this.prisma,
    });
    eventConsumers.push(repliesConsumer);
    await repliesConsumer.start();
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
                'production.outbox.worker_error',
              );
            },
          }
        : {}),
    });
    outboxWorker.start();

    this.logger?.info(
      { queues: queues.map(([name]) => name) },
      'production.rpc.serving',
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
