import {
  Inject,
  Injectable,
  Optional,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { LOGGER } from '@bkdash/common';
import {
  NOTIFICATION_DEVICE_REGISTER_RPC,
  NOTIFICATION_DEVICE_REMOVE_RPC,
} from '@bkdash/contracts';
import {
  MessagingSupervisor,
  RpcServer,
  type MessagingSession,
} from '@bkdash/messaging';
import type { ChannelModel } from 'amqplib';
import type { Logger as PinoLogger } from 'pino';
import { DeviceRpcHandlers } from './device-rpc.handlers.js';
import { DeviceService } from './device.service.js';

/** DI token carrying the RabbitMQ URL serving the device RPCs (shared). */
export const DEVICE_RPC_RABBIT_URL = Symbol('bkdash.notification.device.rabbitUrl');

/**
 * Serves `notification.device.register` and `notification.device.remove`
 * (P0.7) on the broker the notification service already uses. A missing
 * broker token makes it a no-op, keeping brokerless boots legitimate.
 */
@Injectable()
export class NotificationRpcRunner
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private supervisor?: MessagingSupervisor;

  constructor(
    @Optional() @Inject(DEVICE_RPC_RABBIT_URL)
    private readonly rabbitUrl?: string,
    @Inject(DeviceService)
    private readonly devices?: DeviceService,
    @Optional() @Inject(LOGGER)
    private readonly logger?: PinoLogger,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.rabbitUrl || !this.devices) {
      return;
    }
    const supervisor = new MessagingSupervisor({
      url: this.rabbitUrl,
      scope: 'notification.device',
      ...(this.logger ? { logger: this.logger } : {}),
      session: (connection) => this.open(connection),
    });
    this.supervisor = supervisor;
    await supervisor.start();
  }

  private async open(connection: ChannelModel): Promise<MessagingSession> {
    const devices = this.devices;
    if (devices === undefined) {
      throw new Error('notification.device: DeviceService is not configured');
    }
    const channel = await connection.createChannel();
    channel.on('error', (err: Error) => {
      this.logger?.error(
        { err: err.message },
        'notification.device.channel_error',
      );
    });
    const handlers = new DeviceRpcHandlers(devices);
    const server = new RpcServer(channel);
    const consumerTags: string[] = [];
    consumerTags.push(
      await server.serve(NOTIFICATION_DEVICE_REGISTER_RPC, (raw) =>
        handlers.handleRegister(raw),
      ),
    );
    consumerTags.push(
      await server.serve(NOTIFICATION_DEVICE_REMOVE_RPC, (raw) =>
        handlers.handleRemove(raw),
      ),
    );
    this.logger?.info(
      {
        queues: [
          NOTIFICATION_DEVICE_REGISTER_RPC,
          NOTIFICATION_DEVICE_REMOVE_RPC,
        ],
      },
      'notification.device.rpc_serving',
    );

    return {
      stop: async () => {
        for (const tag of consumerTags) {
          await channel.cancel(tag).catch(() => undefined);
        }
        await server.drain().catch(() => undefined);
        await Promise.race([
          channel.close().catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
        ]);
      },
    };
  }

  async onApplicationShutdown(): Promise<void> {
    await this.supervisor?.stop().catch(() => undefined);
    this.supervisor = undefined;
  }
}
