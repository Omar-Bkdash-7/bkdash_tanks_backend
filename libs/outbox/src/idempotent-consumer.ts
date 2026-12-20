import type { ConfirmChannel } from 'amqplib';
import type { EventEnvelope } from '@bkdash/contracts';
import { EventConsumer } from '@bkdash/messaging';
import type { RawSqlClient, RawSqlTransactionalClient } from './client.js';

/**
 * Idempotent consumer (docs/design/16-libs.md "idempotent consumer",
 * docs/design/03-common-tables.md `processed_messages`):
 *
 * Delivery is at-least-once; processing is effectively once:
 *
 * - on every delivery, ONE interactive transaction inserts the
 *   `(consumer, message_id)` row with `ON CONFLICT DO NOTHING` **first** and
 *   then runs the effect — same transaction, so a failed effect rolls the
 *   dedupe row back and the redelivery applies it again;
 * - no row inserted → the delivery is a duplicate: skip the effect and ack
 *   straight away (never retry, never DLQ);
 * - handler failures flow into the retry/DLQ machinery of {@link EventConsumer}
 *   (delay queues, 12-events.md policy) — the rolled-back insert makes the
 *   retry a clean first application.
 */

export interface IdempotentConsumerOptions {
  /**
   * The consumer name persisted in `processed_messages.consumer`
   * (VarChar(80), NOT NULL), for example `inventory-stock`.
   */
  consumerName: string;
  /** Client opening the transaction that deduplicates and applies the effect. */
  client: RawSqlTransactionalClient;
  /** Interactive transaction timeout in ms (Prisma `timeout`). Default 15 s. */
  transactionTimeoutMs?: number;
  /** Forwarded to {@link EventConsumer} (12-events.md retry policy). */
  retryDelaysMs?: readonly number[];
  /** Max unacked deliveries for this queue; defaults to 10 (see EventConsumer). */
  prefetch?: number;
}

const INSERT_PROCESSED_SQL = `
INSERT INTO processed_messages (consumer, message_id)
VALUES ($1::varchar, $2::uuid)
ON CONFLICT (consumer, message_id) DO NOTHING
`.trim();

export abstract class IdempotentConsumer extends EventConsumer {
  private readonly consumerName: string;
  private readonly client: RawSqlTransactionalClient;
  private readonly transactionTimeoutMs: number;

  constructor(
    channel: ConfirmChannel,
    queue: string,
    dlq: string,
    options: IdempotentConsumerOptions,
  ) {
    const { consumerName } = options;
    if (consumerName.length === 0 || consumerName.length > 80) {
      throw new Error(
        `IdempotentConsumer: consumerName must be 1..80 characters ("${consumerName}")`,
      );
    }
    super(channel, queue, dlq, options.retryDelaysMs, {
      prefetch: options.prefetch,
    });
    this.consumerName = consumerName;
    this.client = options.client;
    this.transactionTimeoutMs = options.transactionTimeoutMs ?? 15_000;
  }

  /**
   * The business effect. Runs INSIDE the insert-first transaction, so with
   * the framework insert it commits atomically; a throw rolls both back and
   * the redelivery applies the event again.
   *
   * `tx` is the structural raw client shared with `libs/outbox`; a service
   * that wants the typed Prisma API narrows it to its own
   * `Prisma.TransactionClient` (same connection, same transaction).
   */
  protected abstract apply(
    tx: RawSqlClient,
    envelope: EventEnvelope,
  ): Promise<void>;

  /** Insert-first dedupe wiring for the {@link EventConsumer} pipeline. */
  protected async handleEnvelope(envelope: EventEnvelope): Promise<void> {
    await this.client.$transaction(
      async (tx) => {
        const inserted = await tx.$executeRawUnsafe(
          INSERT_PROCESSED_SQL,
          this.consumerName,
          envelope.id,
        );
        if (Number(inserted) === 0) {
          // Duplicate delivery: skip the effects entirely.
          return 'duplicate' as const;
        }
        await this.apply(tx, envelope);
        return 'applied' as const;
      },
      { maxWait: 5_000, timeout: this.transactionTimeoutMs },
    );
    // Skipped duplicates just ack; failures reject out of this method and the
    // EventConsumer base takes over (delay queues → DLQ).
  }
}
