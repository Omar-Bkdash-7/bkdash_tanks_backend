import {
  Inject,
  Injectable,
  MiddlewareConsumer,
  Module,
  NestModule,
  Optional,
  type DynamicModule,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
  type Provider,
} from '@nestjs/common';
import { LOGGER } from '@bkdash/common';
import {
  INVENTORY_ITEM_CHANGED_EVENT,
  INVENTORY_MOVEMENTS_REJECTED_EVENT,
} from '@bkdash/contracts';
import {
  CorrelationIdMiddleware,
  ConfigModule,
  HealthModule,
  LoggingModule,
  MetricsModule,
  type AppConfig,
} from '@bkdash/common';
import {
  FirebaseModule,
  FirebaseService,
  type FirebaseConfig,
} from '@bkdash/firebase';
import {
  MessagingSupervisor,
  RpcClient,
  setupTopology,
  type MessagingSession,
} from '@bkdash/messaging';
import type { ChannelModel } from 'amqplib';
import type { Logger as PinoLogger } from 'pino';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import type { NotificationConfig } from './config/notification.config.js';
import { Mailer } from './mail/mailer.js';
import { NotificationService } from './notification.service.js';
import { PrismaModule } from './prisma/prisma.module.js';
import {
  OTP_SEND_QUEUE,
  OtpSendCommandConsumer,
} from './otp-command/otp-command.consumer.js';
import {
  NOTIFICATION_INVENTORY_DLQ,
  NOTIFICATION_INVENTORY_QUEUE,
  SalesEventsConsumer,
} from './events/sales-events.consumer.js';
import { AuthStaffRecipients } from './events/staff-recipients.js';
import { DeviceService } from './devices/device.service.js';
import {
  DEVICE_RPC_RABBIT_URL,
  NotificationRpcRunner,
} from './devices/device-rpc.runner.js';
import {
  DisabledPushSender,
  FirebasePushSender,
  PUSH_SENDER,
} from './push/push-sender.js';

/** DI token carrying the validated notification environment. */
export const NOTIFICATION_CONFIG = Symbol('bkdash.notification.config');
/** DI token carrying the RabbitMQ URL of the OTP command queue. */
export const OTP_COMMAND_RABBIT_URL = Symbol(
  'bkdash.notification.otp.rabbitUrl',
);

/**
 * Runs the ephemeral `notification.otp.send` consumer for the lifetime of
 * the app: opens one amqplib connection + channel at bootstrap, starts the
 * consumer (asserting its durable queue idempotently) and tears everything
 * down on shutdown. A missing RabbitMQ token makes it a no-op — brokerless
 * boots (the generated e2e, unit tests) are legitimate.
 *
 * The connection belongs to a {@link MessagingSupervisor} session, so a
 * RabbitMQ restart re-asserts the queue and restarts the consumer.
 */
@Injectable()
export class OtpCommandRunner
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private supervisor?: MessagingSupervisor;

  constructor(
    @Optional() @Inject(OTP_COMMAND_RABBIT_URL)
    private readonly rabbitUrl?: string,
    @Inject(NotificationService)
    private readonly notifications?: NotificationService,
    @Optional() @Inject(LOGGER)
    private readonly logger?: PinoLogger,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.rabbitUrl || !this.notifications) {
      return; // Brokerless boot (generated e2e, unit tests).
    }
    const supervisor = new MessagingSupervisor({
      url: this.rabbitUrl,
      scope: 'notification.otp',
      ...(this.logger ? { logger: this.logger } : {}),
      session: (connection) => this.open(connection),
    });
    this.supervisor = supervisor;
    await supervisor.start();
  }

  /** Starts the OTP command consumer on one live connection. */
  private async open(connection: ChannelModel): Promise<MessagingSession> {
    const notifications = this.notifications;
    if (notifications === undefined) {
      // Guarded at bootstrap; a reconnect must not build a consumer without
      // the service it delivers through.
      throw new Error('notification.otp: NotificationService is not configured');
    }
    const channel = await connection.createChannel();
    channel.on('error', (err: Error) => {
      this.logger?.error(
        { err: err.message },
        'notification.otp.channel_error',
      );
    });
    const consumer = new OtpSendCommandConsumer(
      channel,
      OTP_SEND_QUEUE,
      notifications,
      this.logger,
    );
    const consumerTag = await consumer.start();
    this.logger?.info(
      { queue: OTP_SEND_QUEUE, consumerTag },
      'notification.otp.consumer_started',
    );

    return {
      stop: async () => {
        await consumer.stop().catch(() => undefined);
        await channel.close().catch(() => undefined);
      },
    };
  }

  async onApplicationShutdown(): Promise<void> {
    await this.supervisor?.stop().catch(() => undefined);
    this.supervisor = undefined;
  }
}

/**
 * Consumes the sales events of the catalog (M4.3: `sales.customer.approved` →
 * the approval email; M4.4: `sales.order.requested` → the staff alert, whose
 * recipients come from `auth.users.by-permission` over the same channel).
 * Like the OTP runner, a missing broker token makes it a no-op, so
 * brokerless boots stay legitimate, and the connection is a
 * {@link MessagingSupervisor} session so a broker restart re-binds the queue.
 */
@Injectable()
export class SalesEventsRunner
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private supervisor?: MessagingSupervisor;

  constructor(
    @Optional() @Inject(OTP_COMMAND_RABBIT_URL)
    private readonly rabbitUrl?: string,
    @Inject(NotificationService)
    private readonly notifications?: NotificationService,
    @Optional() @Inject(LOGGER)
    private readonly logger?: PinoLogger,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.rabbitUrl || !this.notifications) {
      return; // Brokerless boot.
    }
    const supervisor = new MessagingSupervisor({
      url: this.rabbitUrl,
      scope: 'notification.sales',
      ...(this.logger ? { logger: this.logger } : {}),
      session: (connection) => this.open(connection),
    });
    this.supervisor = supervisor;
    await supervisor.start();
  }

  /** Declares the sales bindings and starts the consumer on one connection. */
  private async open(connection: ChannelModel): Promise<MessagingSession> {
    const notifications = this.notifications;
    if (notifications === undefined) {
      throw new Error(
        'notification.sales: NotificationService is not configured',
      );
    }
    const channel = await connection.createConfirmChannel();
    channel.on('error', (err: Error) => {
      this.logger?.error(
        { err: err.message },
        'notification.sales.channel_error',
      );
    });
    // The queue, its delay queues and the sales event bindings are asserted
    // here, before the consumer starts.
    await setupTopology(channel, {
      bindings: [
        {
          consumer: 'notification',
          producer: 'sales',
          patterns: [...SalesEventsConsumer.salesPatterns],
        },
        {
          consumer: 'notification',
          producer: 'inventory',
          patterns: [INVENTORY_MOVEMENTS_REJECTED_EVENT, INVENTORY_ITEM_CHANGED_EVENT],
        },
      ],
    });
    const rpcClient = new RpcClient(channel);
    await rpcClient.start();
    const recipients = new AuthStaffRecipients({ client: rpcClient });
    const consumer = new SalesEventsConsumer(channel, notifications, recipients);
    const inventoryConsumer = new SalesEventsConsumer(
      channel,
      notifications,
      recipients,
      undefined,
      NOTIFICATION_INVENTORY_QUEUE,
      NOTIFICATION_INVENTORY_DLQ,
    );
    const consumerTag = await consumer.start();
    const inventoryConsumerTag = await inventoryConsumer.start();

    return {
      stop: async () => {
        await inventoryConsumer.stop(inventoryConsumerTag).catch(() => undefined);
        await consumer.stop(consumerTag).catch(() => undefined);
        await rpcClient.stop().catch(() => undefined);
        await channel.close().catch(() => undefined);
      },
    };
  }

  async onApplicationShutdown(): Promise<void> {
    await this.supervisor?.stop().catch(() => undefined);
    this.supervisor = undefined;
  }
}

@Module({})
export class AppModule implements NestModule {
  /**
   * `main.ts` validates the environment first and shares the same validated
   * configs and logger instance with the framework (the M0.6 opt-in
   * pattern): the notification stack — Prisma ledger, Mailer and the OTP
   * command consumer — is provided ONLY when its environment is passed, so
   * the generated boot e2e keeps working without any of it.
   */
  static forRoot(options: {
    config: AppConfig;
    logger: PinoLogger;
    /** Validated by `loadNotificationConfig` (absent in bare boots). */
    notification?: NotificationConfig;
    /** Overrides `notification.databaseUrl` (Testcontainers int tests). */
    prismaUrl?: string;
    /** When set, the app consumes the ephemeral `notification.otp.send`. */
    rabbitUrl?: string;
    /** Validated Firebase Admin configuration; absent keeps FCM off. */
    firebase?: FirebaseConfig;
  }): DynamicModule {
    const databaseUrl =
      options.prismaUrl ?? options.notification?.databaseUrl;
    const imports: DynamicModule[] = [
      ConfigModule.forRoot({ config: options.config }),
      LoggingModule.forRoot({ logger: options.logger }),
      // M6.9: GET /metrics and the request counter.
      MetricsModule.forRoot(options.prismaUrl ? { postgresUrl: options.prismaUrl } : {}),
      // Readiness follows the dependencies the pod actually serves from
      // (M6.2): a stopped database or broker turns /health/ready into a 503.
      HealthModule.forRoot({
        ...(databaseUrl ? { postgres: databaseUrl } : {}),
        ...(options.rabbitUrl ? { rabbitmq: options.rabbitUrl } : {}),
      }),
    ];
    const providers: Provider[] = [AppService];

    if (options.notification) {
      // The ledger is not optional: a notification service that cannot
      // record its sends is a misconfiguration, not a degraded mode.
      const prismaUrl = options.prismaUrl ?? options.notification.databaseUrl;
      imports.push(PrismaModule.forRoot({ url: prismaUrl }));
      providers.push(
        {
          provide: NOTIFICATION_CONFIG,
          useValue: options.notification,
        },
        {
          provide: Mailer,
          useFactory: (config: NotificationConfig) =>
            new Mailer({
              host: config.smtpHost,
              port: config.smtpPort,
              from: config.smtpFrom,
              ...(config.smtpUser === undefined ? {} : { user: config.smtpUser }),
              ...(config.smtpPassword === undefined ? {} : { password: config.smtpPassword }),
              secure: config.smtpSecure,
            }),
          inject: [NOTIFICATION_CONFIG],
        },
        DeviceService,
        NotificationService,
      );
    }
    if (options.rabbitUrl) {
      if (!options.notification) {
        throw new Error(
          'AppModule.forRoot: rabbitUrl requires the notification config',
        );
      }
      providers.push(
        { provide: OTP_COMMAND_RABBIT_URL, useValue: options.rabbitUrl },
        { provide: DEVICE_RPC_RABBIT_URL, useValue: options.rabbitUrl },
        OtpCommandRunner,
        SalesEventsRunner,
        NotificationRpcRunner,
      );
    }
    if (options.firebase) {
      // P0.7: the Admin app exists only when a credential was configured. The
      // module is imported conditionally, so an unconfigured deployment has
      // no provider and no credential requirement (the notification stack's
      // opt-in pattern).
      imports.push(FirebaseModule.forRoot(options.firebase));
      providers.push({
        provide: PUSH_SENDER,
        useFactory: (firebase: FirebaseService) =>
          new FirebasePushSender(firebase),
        inject: [FirebaseService],
      });
    } else {
      providers.push({
        provide: PUSH_SENDER,
        useValue: new DisabledPushSender(),
      });
    }

    return {
      module: AppModule,
      imports,
      controllers: [AppController],
      providers,
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    // Every request gets a correlation id carried by AsyncLocalStorage.
    consumer.apply(CorrelationIdMiddleware).forRoutes('*');
  }
}
