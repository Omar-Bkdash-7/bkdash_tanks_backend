import { Inject, Injectable, Optional } from '@nestjs/common';
import { LOGGER } from '@bkdash/common';
import {
  MessagingSupervisor,
  setupTopology,
  type MessagingSession,
} from '@bkdash/messaging';
import type { ChannelModel } from 'amqplib';
import type { Logger as PinoLogger } from 'pino';
import {
  SessionRevocationConsumer,
} from './session-revocation.consumer.js';
import type { SessionRevocationStore } from './revocation.store.js';
import {
  GATEWAY_ACCESS_TOKEN_TTL,
  GATEWAY_RABBIT_URL,
  SESSION_REVOCATIONS,
} from '../tokens.js';

/** The gateway's queue over the auth-produced events (topology naming). */
const BINDINGS = [
  {
    consumer: 'gateway',
    producer: 'auth',
    patterns: ['auth.session.revoked.*'],
  },
] as const;

/**
 * Runs the gateway's event consumption for the lifetime of the app
 * (docs/tasks/m1.md M1.8): one amqplib connection at bootstrap, the
 * idempotent topology of the shared messaging lib (the durable queue
 * `gateway.auth` + its DLQ + the three delay queues), then the
 * `auth.session.revoked` consumer writing the Redis revocation keys.
 *
 * A missing broker token makes it all a no-op — brokerless boots (the bare
 * unit/e2e specs of M1.7) are legitimate, exactly like auth's runner.
 *
 * The wiring is a {@link MessagingSupervisor} session: after a broker restart
 * the queue is re-bound and re-consumed, so a revocation published later still
 * reaches Redis.
 */
@Injectable()
export class SessionRevocationRunner {
  private supervisor?: MessagingSupervisor;

  constructor(
    @Inject(SESSION_REVOCATIONS)
    private readonly store: SessionRevocationStore,
    @Inject(GATEWAY_RABBIT_URL) @Optional()
    private readonly rabbitUrl?: string,
    @Optional() @Inject(GATEWAY_ACCESS_TOKEN_TTL)
    private readonly accessTokenTtlSeconds?: number,
    @Optional() @Inject(LOGGER) private readonly logger?: PinoLogger,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.rabbitUrl) {
      return; // Brokerless boot.
    }
    const supervisor = new MessagingSupervisor({
      url: this.rabbitUrl,
      scope: 'gateway.revocation',
      ...(this.logger ? { logger: this.logger } : {}),
      session: (connection) => this.open(connection),
    });
    this.supervisor = supervisor;
    await supervisor.start();
  }

  /**
   * Declares the topology and starts the revocation consumer on one live
   * connection; the supervisor re-runs it after every reconnect.
   */
  private async open(connection: ChannelModel): Promise<MessagingSession> {
    const channel = await connection.createConfirmChannel();
    channel.on('error', (err: Error) => {
      this.logger?.error(
        { err: err.message },
        'gateway.revocation.channel_error',
      );
    });

    const topology = await setupTopology(channel, {
      bindings: BINDINGS.map((binding) => ({ ...binding, patterns: [...binding.patterns] })),
    });
    const queue = topology.queues[0]?.queue ?? 'gateway.auth';

    const consumer = new SessionRevocationConsumer(
      channel,
      this.store,
      this.accessTokenTtlSeconds ?? 900,
      this.logger,
    );
    await consumer.start();

    this.logger?.info(
      { queue, event: 'auth.session.revoked.*' },
      'gateway.revocation.consuming',
    );

    return {
      stop: async () => {
        // Cancel, then let the revocation already delivered finish its write
        // before the channel closes (M6.2).
        await consumer.stop().catch(() => undefined);
        // A channel killed by the broker never settles its close promise —
        // cap it (the M1.3 transport lesson, ephemeral.ts).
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
