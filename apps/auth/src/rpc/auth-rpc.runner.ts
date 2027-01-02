import { Inject, Injectable, Optional } from '@nestjs/common';
import { LOGGER } from '@bkdash/common';
import {
  AUTH_LOGOUT_RPC,
  AUTH_OTP_REQUEST_RPC,
  AUTH_OTP_VERIFY_RPC,
  AUTH_REFRESH_RPC,
  AUTH_REGISTER_RPC,
  AUTH_USER_CREATE_RPC,
  AUTH_USER_DELETE_RPC,
  AUTH_USER_SET_PERMISSIONS_RPC,
  AUTH_USER_SET_STATUS_RPC,
  AUTH_USERS_BY_PERMISSION_RPC,
  AUTH_USERS_BY_ROLE_RPC,
  AUTH_USERS_LIST_RPC,
  OTP_SEND_COMMAND,
  newEventId,
} from '@bkdash/contracts';
import {
  OutboxService,
  OutboxWorker,
  PostgresOutboxWakeup,
} from '@bkdash/outbox';
import {
  EventPublisher,
  MessagingSupervisor,
  RpcServer,
  setupTopology,
  publishEphemeralCommand,
  type MessagingSession,
} from '@bkdash/messaging';
import type { ChannelModel } from 'amqplib';
import type { Logger as PinoLogger } from 'pino';
import type { OtpConfig } from '../config/otp.config.js';
import type { AuthRateLimitConfig } from '../config/rate-limit.config.js';
import type { RefreshConfig } from '../session/session.config.js';
import { SessionService } from '../session/session.service.js';
import { OTP_CONFIG } from '../otp/otp.tokens.js';
import {
  RATE_LIMIT_CONFIG,
  RATE_LIMIT_STORE,
} from '../ratelimit/rate-limit.tokens.js';
import type { AuthRateLimitStore } from '../ratelimit/rate-limit.store.js';
import { OtpService } from '../otp/otp.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { TokenService } from '../token/token.service.js';
import { OtpRpcHandlers, type OtpCommandPublisher } from './otp-rpc.handlers.js';
import { AccountRpcHandlers } from './account-rpc.handlers.js';
import { RegisterRpcHandlers } from './register-rpc.handlers.js';
import { SessionRpcHandlers } from './session-rpc.handlers.js';
import { UserAdminRpcHandlers } from './user-admin-rpc.handlers.js';

/** DI tokens wired by AppModule (the values Nest cannot resolve alone). */
export const TOKEN_SERVICE = Symbol('bkdash.auth.token.service');
export const REFRESH_CONFIG = Symbol('bkdash.auth.refresh.config');
/** The RabbitMQ URL serving the `auth.*` queues (optional → brokerless). */
export const AUTH_RPC_RABBIT_URL = Symbol('bkdash.auth.rpc.rabbitUrl');

/**
 * Runs the auth service's ten RPC queues for the lifetime of the app
 * (docs/tasks/m1.md M1.4 + M1.5 + M1.6): one amqplib connection at
 * bootstrap — a serving channel for the login trio, `auth.register` /
 * `auth.refresh` / `auth.logout`, the five management queues
 * (`auth.user.create`, `auth.user.set-permissions`, `auth.user.set-status`,
 * `auth.users.list`, `auth.users.by-permission`), the ephemeral OTP command
 * published through it, and a CONFIRM channel feeding the transactional
 * outbox worker that publishes `auth.user.registered` / `auth.user.created`
 * / `auth.user.status-changed` / `auth.session.revoked` (with broker
 * confirms). A missing broker token makes it all a no-op — bare boots (the
 * generated e2e, unit tests) are legitimate.
 */
@Injectable()
export class AuthRpcRunner {
  private supervisor?: MessagingSupervisor;

  constructor(
    private readonly prisma: PrismaService,
    private readonly otp: OtpService,
    @Inject(OTP_CONFIG) private readonly otpConfig: OtpConfig,
    @Inject(TOKEN_SERVICE) private readonly tokens: TokenService,
    @Inject(REFRESH_CONFIG) private readonly refreshConfig: RefreshConfig,
    @Optional() @Inject(RATE_LIMIT_STORE)
    private readonly rateLimit?: AuthRateLimitStore,
    @Optional() @Inject(RATE_LIMIT_CONFIG)
    private readonly rateLimitConfig?: AuthRateLimitConfig,
    @Optional() @Inject(AUTH_RPC_RABBIT_URL)
    private readonly rabbitUrl?: string,
    @Optional() @Inject(LOGGER) private readonly logger?: PinoLogger,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.rabbitUrl) {
      return; // Brokerless boot.
    }
    const supervisor = new MessagingSupervisor({
      url: this.rabbitUrl,
      scope: 'auth.rpc',
      ...(this.logger ? { logger: this.logger } : {}),
      session: (connection) => this.open(connection),
    });
    this.supervisor = supervisor;
    await supervisor.start();
  }

  /**
   * Opens the auth queues and outbox worker on one live connection; the
   * supervisor runs it again after every reconnect.
   */
  private async open(connection: ChannelModel): Promise<MessagingSession> {
    const channel = await connection.createChannel();
    channel.on('error', (err: Error) => {
      this.logger?.error({ err: err.message }, 'auth.rpc.channel_error');
    });
    const consumerTags: string[] = [];
    const publishOtp: OtpCommandPublisher = async (command, ttlMs) => {
      await publishEphemeralCommand(channel, OTP_SEND_COMMAND, command, {
        ttlMs,
        correlationId: command.correlationId,
        messageId: newEventId(),
      });
    };

    const outbox = new OutboxService();
    const sessions = new SessionService({
      prisma: this.prisma,
      tokens: this.tokens,
      refreshConfig: this.refreshConfig,
      outbox,
      ...(this.logger ? { logger: this.logger } : {}),
    });
    const otpHandlers = new OtpRpcHandlers({
      prisma: this.prisma,
      otp: this.otp,
      otpConfig: this.otpConfig,
      tokens: this.tokens,
      sessions,
      publishOtp,
      // M1.8: the per-identity dampers (absent in bare boots → unlimited).
      ...(this.rateLimit ? { rateLimit: this.rateLimit } : {}),
      ...(this.rateLimitConfig
        ? { rateLimitConfig: this.rateLimitConfig }
        : {}),
      ...(this.logger ? { logger: this.logger } : {}),
    });
    const registerHandlers = new RegisterRpcHandlers({
      prisma: this.prisma,
      outbox,
      ...(this.rateLimit ? { rateLimit: this.rateLimit } : {}),
      ...(this.rateLimitConfig
        ? { rateLimitConfig: this.rateLimitConfig }
        : {}),
      ...(this.logger ? { logger: this.logger } : {}),
    });
    const sessionHandlers = new SessionRpcHandlers({
      sessions,
      ...(this.logger ? { logger: this.logger } : {}),
    });
    const userAdminHandlers = new UserAdminRpcHandlers({
      prisma: this.prisma,
      sessions,
      outbox,
      ...(this.logger ? { logger: this.logger } : {}),
    });
    const accountHandlers = new AccountRpcHandlers({
      prisma: this.prisma,
      sessions,
      outbox,
      ...(this.logger ? { logger: this.logger } : {}),
    });

    const server = new RpcServer(channel);
    consumerTags.push(
      await server.serve(AUTH_OTP_REQUEST_RPC, (raw, ctx) =>
        otpHandlers.handleRequest(raw, ctx),
      ),
    );
    consumerTags.push(
      await server.serve(AUTH_OTP_VERIFY_RPC, (raw, ctx) =>
        otpHandlers.handleVerify(raw, ctx),
      ),
    );
    consumerTags.push(
      await server.serve(AUTH_REGISTER_RPC, (raw, ctx) =>
        registerHandlers.handleRegister(raw, ctx),
      ),
    );
    consumerTags.push(
      await server.serve(AUTH_REFRESH_RPC, (raw, ctx) =>
        sessionHandlers.handleRefresh(raw, ctx),
      ),
    );
    consumerTags.push(
      await server.serve(AUTH_LOGOUT_RPC, (raw, ctx) =>
        sessionHandlers.handleLogout(raw, ctx),
      ),
    );
    consumerTags.push(
      await server.serve(AUTH_USER_DELETE_RPC, (raw, ctx) =>
        accountHandlers.handleDelete(raw, ctx),
      ),
    );
    consumerTags.push(
      await server.serve(AUTH_USER_CREATE_RPC, (raw, ctx) =>
        userAdminHandlers.handleCreate(raw, ctx),
      ),
    );
    consumerTags.push(
      await server.serve(AUTH_USER_SET_PERMISSIONS_RPC, (raw, ctx) =>
        userAdminHandlers.handleSetPermissions(raw, ctx),
      ),
    );
    consumerTags.push(
      await server.serve(AUTH_USER_SET_STATUS_RPC, (raw, ctx) =>
        userAdminHandlers.handleSetStatus(raw, ctx),
      ),
    );
    consumerTags.push(
      await server.serve(AUTH_USERS_LIST_RPC, (raw, ctx) =>
        userAdminHandlers.handleList(raw, ctx),
      ),
    );
    consumerTags.push(
      await server.serve(AUTH_USERS_BY_PERMISSION_RPC, (raw, ctx) =>
        userAdminHandlers.handleByPermission(raw, ctx),
      ),
    );
    consumerTags.push(
      await server.serve(AUTH_USERS_BY_ROLE_RPC, (raw) =>
        userAdminHandlers.handleByRole(raw),
      ),
    );

    // The outbox side: assert the events exchange (idempotent), then publish
    // due rows on a CONFIRM channel — the worker resolves per-row only after
    // the broker confirms.
    const eventsChannel = await connection.createConfirmChannel();
    eventsChannel.on('error', (err: Error) => {
      this.logger?.error({ err: err.message }, 'auth.outbox.channel_error');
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
                { err: error instanceof Error ? error.message : String(error) },
                'auth.outbox.worker_error',
              );
            },
          }
        : {}),
    });
    outboxWorker.start();

    this.logger?.info(
      {
        queues: [
          AUTH_OTP_REQUEST_RPC,
          AUTH_OTP_VERIFY_RPC,
          AUTH_REGISTER_RPC,
          AUTH_REFRESH_RPC,
          AUTH_LOGOUT_RPC,
          AUTH_USER_DELETE_RPC,
          AUTH_USER_CREATE_RPC,
          AUTH_USER_SET_PERMISSIONS_RPC,
          AUTH_USER_SET_STATUS_RPC,
          AUTH_USERS_LIST_RPC,
          AUTH_USERS_BY_PERMISSION_RPC,
          AUTH_USERS_BY_ROLE_RPC,
        ],
      },
      'auth.rpc.serving',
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
        // A channel killed by the broker (e.g. a 404) never settles its close
        // promise — cap it (the M1.3 transport lesson, ephemeral.ts).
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
