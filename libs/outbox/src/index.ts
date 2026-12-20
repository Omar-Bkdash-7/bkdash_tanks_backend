// @bkdash/outbox — transactional outbox and idempotent consumer
// (docs/design/16-libs.md "outbox"/"idempotent consumer", M0.8).

export type { RawSqlClient, RawSqlTransactionalClient } from './client.js';
export { IdempotentConsumer, type IdempotentConsumerOptions } from './idempotent-consumer.js';
export {
  OutboxService,
  type OutboxRowHeaders,
  type OutboxScope,
} from './outbox.service.js';
export {
  OutboxWorker,
  DEFAULT_BACKOFF_DELAYS_MS,
  DEFAULT_BATCH_SIZE,
  DEFAULT_CLAIM_LEASE_MS,
  DEFAULT_MAX_POLL_INTERVAL_MS,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_PUBLISH_CONCURRENCY,
  MAX_BATCH_SIZE,
  MAX_PUBLISH_CONCURRENCY,
  type OutboxPublisher,
  type OutboxWorkerOptions,
} from './outbox.worker.js';
export {
  OUTBOX_NOTIFY_CHANNEL,
  type OutboxWakeupSource,
} from './wakeup.js';
export {
  PostgresOutboxWakeup,
  type OutboxWakeupClient,
  type PostgresOutboxWakeupOptions,
} from './postgres-wakeup.js';
