import {
  AUTH_SESSION_REVOKED_EVENT,
  authSessionRevokedDataSchema,
  type EventEnvelope,
} from '@bkdash/contracts';
import { EventConsumer, type EventConsumerOptions } from '@bkdash/messaging';
import { revocationTtlMs, type SessionRevocationStore } from './revocation.store.js';
import type { Logger as PinoLogger } from 'pino';

/**
 * The consumer of `auth.session.revoked` (docs/tasks/m1.md M1.8): the
 * gateway's durable queue `gateway.auth` (the `<consumer>.<producer>`
 * naming of the shared topology), bound to `auth.session.revoked.*` on the
 * events exchange.
 *
 * The envelope's data is a CLOSED UNION (M1.5): `{sid}` — logout or token
 * reuse, one session — or `{userId}` — a suspension's revokeAllSessions,
 * where the publisher CANNOT enumerate the victim's sessions. The two
 * shapes write the two key families the guard checks:
 *
 * - `{sid}`      → `revoked:sid:{sid}`
 * - `{userId}`   → `revoked:user:{userId}`
 *
 * both for the access-token lifetime (plus the skew buffer of
 * revocationTtlMs): any token minted before the revocation dies within it,
 * and anything later fails verification in auth anyway.
 *
 * The base class owns the retry policy: a handler failure rides the
 * delay-queue backoff (5s/30s/5min) and then the DLQ — a temporarily
 * unavailable Redis retries instead of dropping the revocation.
 */
export class SessionRevocationConsumer extends EventConsumer {
  constructor(
    channel: import('amqplib').ConfirmChannel,
    private readonly store: SessionRevocationStore,
    private readonly accessTokenTtlSeconds: number,
    private readonly logger?: PinoLogger,
    options?: EventConsumerOptions,
  ) {
    super(channel, 'gateway.auth', 'gateway.auth.dlq', undefined, options);
  }

  protected async handleEnvelope(envelope: EventEnvelope): Promise<void> {
    if (envelope.type !== AUTH_SESSION_REVOKED_EVENT) {
      // The queue is bound to the one pattern; anything else is a topology
      // mistake — log it and ack (the retry policy must not spin on it).
      this.logger?.warn(
        { type: envelope.type },
        'gateway.revocation.unexpected_event',
      );
      return;
    }

    const data = authSessionRevokedDataSchema.parse(envelope.data);
    const ttlMs = revocationTtlMs(this.accessTokenTtlSeconds);

    if ('sid' in data) {
      await this.store.revokeSid(data.sid, ttlMs);
      this.logger?.info(
        { correlationId: envelope.correlationId, shape: 'sid' },
        'gateway.revocation.applied',
      );
      return;
    }
    await this.store.revokeUser(data.userId, ttlMs);
    this.logger?.info(
      { correlationId: envelope.correlationId, shape: 'userId' },
      'gateway.revocation.applied',
    );
  }
}
