import { eventEnvelopeSchema, type EventEnvelope } from '@bkdash/contracts';
import type { RawSqlClient } from './client.js';
import { OUTBOX_NOTIFY_CHANNEL } from './wakeup.js';

/**
 * Transactional outbox (docs/design/16-libs.md "outbox",
 * docs/design/03-common-tables.md `outbox_events`):
 *
 * `OutboxService.add(tx, event)` writes the event row **inside the caller's
 * business transaction** — the local state change and the outbox row commit
 * atomically, exactly the one-transaction rule of docs/design/13-flows.md.
 * The row's `id` equals the event id (never a database default), so the
 * at-least-once publish dedupes naturally via the message id.
 *
 * The row is later picked up by {@link OutboxWorker} and published to
 * `bkdash.events`. The INSERT also calls `pg_notify` on
 * {@link OUTBOX_NOTIFY_CHANNEL}: Postgres delivers that notification only if
 * the business transaction commits, waking the worker on the same database.
 */

export interface OutboxScope {
  /** Aggregate archetype, for example `Invoice` (VarChar(40), NOT NULL). */
  aggregateType: string;
  /** Aggregate id the event belongs to (uuid, NOT NULL). */
  aggregateId: string;
}

/** What goes into the `headers` JSON column (03-common-tables.md). */
export interface OutboxRowHeaders {
  correlationId: string;
  causationId?: string;
  actor: EventEnvelope['actor'];
}

const INSERT_SQL = `
WITH inserted AS (
  INSERT INTO outbox_events
    (id, aggregate_type, aggregate_id, type, version, payload, headers, occurred_at)
  VALUES
    ($1::uuid, $2::varchar, $3::uuid, $4::varchar, $5::int, $6::jsonb, $7::jsonb, $8::timestamptz)
  RETURNING id
)
SELECT pg_notify($9::text, '') FROM inserted
`.trim();

/** Small schema guard for the non-envelope scope fields of {@link OutboxScope}. */
function assertScope(scope: OutboxScope): void {
  if (scope.aggregateType.length === 0 || scope.aggregateType.length > 40) {
    throw new Error(
      'outbox_events.aggregate_type must be 1..40 characters ' +
        `("${scope.aggregateType}")`,
    );
  }
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-7][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      scope.aggregateId,
    )
  ) {
    throw new Error(
      `outbox_events.aggregate_id must be a UUID ("${scope.aggregateId}")`,
    );
  }
}

export class OutboxService {
  /**
   * Validates the envelope and writes the outbox row in the CALLER's
   * transaction (row id = event id). Throws before any SQL when the envelope
   * or scope is invalid, so the business transaction only ever rolls back
   * with no partial write.
   */
  async add(
    tx: RawSqlClient,
    event: EventEnvelope,
    scope: OutboxScope,
  ): Promise<void> {
    // Fail fast on an invalid envelope: an outbox row that could never be
    // published must never be committed in the first place.
    eventEnvelopeSchema.parse(event);
    assertScope(scope);

    const headers: OutboxRowHeaders = {
      correlationId: event.correlationId,
      actor: event.actor,
    };
    if (event.causationId !== undefined) {
      headers.causationId = event.causationId;
    }

    const inserted = await tx.$executeRawUnsafe(
      INSERT_SQL,
      event.id,
      scope.aggregateType,
      scope.aggregateId,
      event.type,
      event.version,
      JSON.stringify(event.data),
      JSON.stringify(headers),
      event.occurredAt,
      OUTBOX_NOTIFY_CHANNEL,
    );
    if (Number(inserted) !== 1) {
      throw new Error(
        `outbox_events: INSERT for event ${event.id} affected ${Number(inserted)} rows`,
      );
    }
  }
}
