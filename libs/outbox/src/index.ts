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
  DEFAULT_POLL_INTERVAL_MS,
  type OutboxPublisher,
  type OutboxWorkerOptions,
} from './outbox.worker.js';
