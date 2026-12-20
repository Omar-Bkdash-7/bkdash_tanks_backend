import { Inject, Injectable, Optional } from '@nestjs/common';
import { CONFIG, LOGGER, type AppConfig } from '@bkdash/common';
import {
  HR_ADJUSTMENTS_CREATE_RPC,
  HR_ADJUSTMENTS_LIST_RPC,
  HR_ADJUSTMENTS_VOID_RPC,
  HR_ATTENDANCE_BULK_RPC,
  HR_ATTENDANCE_LIST_RPC,
  HR_ATTENDANCE_RECORD_RPC,
  HR_PAYROLL_ITEMS_PAY_RPC,
  HR_PAYROLL_PERIODS_APPROVE_RPC,
  HR_PAYROLL_PERIODS_CALCULATE_RPC,
  HR_PAYROLL_PERIODS_CANCEL_RPC,
  HR_PAYROLL_PERIODS_CREATE_RPC,
  HR_PAYROLL_PERIODS_GET_RPC,
  HR_PAYROLL_PERIODS_LIST_RPC,
  HR_WORKERS_CREATE_RPC,
  HR_WORKERS_GET_RPC,
  HR_WORKERS_LIST_RPC,
  HR_WORKERS_RATES_ADD_RPC,
  HR_WORKERS_RATES_LIST_RPC,
  HR_WORKERS_UPDATE_RPC,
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
import { AdjustmentsService } from '../adjustments/adjustments.service.js';
import { AttendanceService } from '../attendance/attendance.service.js';
import { PayrollService } from '../payroll/payroll.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { WorkersService } from '../workers/workers.service.js';
import { PayrollRpcHandlers } from './payroll-rpc.handlers.js';
import { AdjustmentRpcHandlers } from './adjustments-rpc.handlers.js';
import { AttendanceRpcHandlers } from './attendance-rpc.handlers.js';
import { WorkerRpcHandlers } from './worker-rpc.handlers.js';

/** The RabbitMQ URL serving the `hr.*` queues (optional → brokerless). */
export const HR_RPC_RABBIT_URL = Symbol('bkdash.hr.rpc.rabbitUrl');

/**
 * Runs the HR service's queues for the lifetime of the app:
 *
 * - M5.1: `hr.workers.create/update/get/list`, `hr.workers.rates.add/list`;
 * - M5.2: `hr.attendance.record/bulk/list`, `hr.adjustments.create/void/list`;
 * - M5.3: `hr.payroll.periods.create/calculate/get/list`;
 * - M5.4: `hr.payroll.periods.approve/cancel`, `hr.payroll.items.pay`.
 *
 * The payroll events side (`hr.wage.paid.v1`) rides the same outbox worker the
 * advances use.
 *
 * The events side is an {@link OutboxWorker} on a confirm channel: an advance
 * writes its `hr.advance.paid.v1` row inside the business transaction, and this
 * worker publishes it once the broker confirms. hr consumes nothing yet, so the
 * topology is asserted with no bindings.
 *
 * The wiring is a {@link MessagingSupervisor} session, so a broker restart
 * rebuilds the queues instead of leaving them without a consumer.
 *
 * A missing broker token makes the runner a no-op — bare boots (the generated
 * e2e, unit tests) stay legitimate, the M1.4 pattern.
 */
@Injectable()
export class HrRpcRunner {
  private supervisor?: MessagingSupervisor;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(HR_RPC_RABBIT_URL)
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
      scope: 'hr.rpc',
      ...(this.logger ? { logger: this.logger } : {}),
      session: (connection) => this.open(connection),
    });
    this.supervisor = supervisor;
    await supervisor.start();
  }

  /**
   * Opens the HR queues on one live connection; the supervisor re-runs it after
   * every reconnect, so the server and its hand-built services are fresh.
   */
  private async open(connection: ChannelModel): Promise<MessagingSession> {
    const channel = await connection.createChannel();
    channel.on('error', (err: Error) => {
      this.logger?.error({ err: err.message }, 'hr.rpc.channel_error');
    });

    const outbox = new OutboxService();
    const workers = new WorkerRpcHandlers(
      new WorkersService(this.prisma),
    );
    const attendance = new AttendanceRpcHandlers(
      new AttendanceService(this.prisma),
    );
    const adjustments = new AdjustmentRpcHandlers(
      new AdjustmentsService(this.prisma, outbox),
    );
    const payroll = new PayrollRpcHandlers(
      new PayrollService(this.prisma, {
        baseCurrency: this.config?.baseCurrency ?? 'SYP',
        overtimeCoefficient: this.config?.payrollOvertimeCoefficient ?? 1.5,
        outbox,
      }),
    );

    const server = new RpcServer(channel);
    const queues: Array<
      [string, (raw: unknown, ctx: RpcHandlerContext) => Promise<unknown>]
    > = [
      [HR_WORKERS_CREATE_RPC, (raw) => workers.handleCreate(raw)],
      [HR_WORKERS_UPDATE_RPC, (raw) => workers.handleUpdate(raw)],
      [HR_WORKERS_GET_RPC, (raw) => workers.handleGet(raw)],
      [HR_WORKERS_LIST_RPC, (raw) => workers.handleList(raw)],
      [HR_WORKERS_RATES_ADD_RPC, (raw) => workers.handleRateAdd(raw)],
      [HR_WORKERS_RATES_LIST_RPC, (raw) => workers.handleRatesList(raw)],
      [HR_ATTENDANCE_RECORD_RPC, (raw) => attendance.handleRecord(raw)],
      [HR_ATTENDANCE_BULK_RPC, (raw) => attendance.handleBulk(raw)],
      [HR_ATTENDANCE_LIST_RPC, (raw) => attendance.handleList(raw)],
      [HR_ADJUSTMENTS_CREATE_RPC, (raw) => adjustments.handleCreate(raw)],
      [HR_ADJUSTMENTS_VOID_RPC, (raw) => adjustments.handleVoid(raw)],
      [HR_ADJUSTMENTS_LIST_RPC, (raw) => adjustments.handleList(raw)],
      [HR_PAYROLL_PERIODS_CREATE_RPC, (raw) => payroll.handleCreate(raw)],
      [HR_PAYROLL_PERIODS_CALCULATE_RPC, (raw) => payroll.handleCalculate(raw)],
      [HR_PAYROLL_PERIODS_GET_RPC, (raw) => payroll.handleGet(raw)],
      [HR_PAYROLL_PERIODS_LIST_RPC, (raw) => payroll.handleList(raw)],
      [HR_PAYROLL_PERIODS_APPROVE_RPC, (raw) => payroll.handleApprove(raw)],
      [HR_PAYROLL_PERIODS_CANCEL_RPC, (raw) => payroll.handleCancel(raw)],
      [HR_PAYROLL_ITEMS_PAY_RPC, (raw) => payroll.handlePayItem(raw)],
    ];

    const consumerTags: string[] = [];
    for (const [name, handler] of queues) {
      consumerTags.push(await server.serve(name, handler));
    }

    // The events side: assert the exchange in publish mode (hr consumes nothing
    // yet), then publish due outbox rows on a CONFIRM channel so a row resolves
    // only after the broker confirms it.
    const eventsChannel = await connection.createConfirmChannel();
    eventsChannel.on('error', (err: Error) => {
      this.logger?.error({ err: err.message }, 'hr.events.channel_error');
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
                'hr.outbox.worker_error',
              );
            },
          }
        : {}),
    });
    outboxWorker.start();

    this.logger?.info(
      { queues: queues.map(([name]) => name) },
      'hr.rpc.serving',
    );

    return {
      stop: async () => {
        for (const tag of consumerTags) {
          await channel.cancel(tag).catch(() => undefined);
        }
        // Cancel first, then let the requests already delivered finish their
        // transactions — before the outbox stops and the channels close
        // (M6.2).
        await server.drain().catch(() => undefined);
        await outboxWorker.stop().catch(() => undefined);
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
