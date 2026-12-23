// The process metrics registry (docs/tasks/m6.md M6.9).
//
// One Registry per process, shared by everything that records: the HTTP
// interceptor, the event consumers in @bkdash/messaging and the outbox age
// collector. `prom-client`'s full default set is registered under the
// `bkdash_` prefix, which is what gives the dashboards CPU and memory without
// a second exporter.

import {
  Counter,
  Gauge,
  Histogram,
  Registry,
  collectDefaultMetrics,
} from 'prom-client';

export const METRICS_REGISTRY = new Registry();

collectDefaultMetrics({ register: METRICS_REGISTRY, prefix: 'bkdash_' });

/**
 * Requests answered, by method, route template and status. The route is the
 * Nest pattern (`/v1/invoices/:invoiceId`), never the concrete path: an id in
 * a label is one series per document and a dead Prometheus.
 */
export const httpRequestsTotal = new Counter({
  name: 'bkdash_http_requests_total',
  help: 'HTTP requests answered, by method, route and status.',
  labelNames: ['method', 'route', 'status'] as const,
  registers: [METRICS_REGISTRY],
});

export const httpRequestDurationSeconds = new Histogram({
  name: 'bkdash_http_request_duration_seconds',
  help: 'HTTP request duration in seconds, by method, route and status.',
  labelNames: ['method', 'route', 'status'] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [METRICS_REGISTRY],
});

/** Event envelopes a consumer finished handling and acked. */
export const eventsProcessedTotal = new Counter({
  name: 'bkdash_events_processed_total',
  help: 'Event envelopes a consumer handled and acked, by event type.',
  labelNames: ['event'] as const,
  registers: [METRICS_REGISTRY],
});

/**
 * Event envelopes whose handler failed. `reason` is where the message went:
 * `retry` (delay queue), `dlq` (exhausted or poisonous).
 */
export const eventsFailedTotal = new Counter({
  name: 'bkdash_events_failed_total',
  help: 'Event envelopes whose handler failed, by event type and outcome.',
  labelNames: ['event', 'reason'] as const,
  registers: [METRICS_REGISTRY],
});

/**
 * Age in seconds of the oldest unpublished outbox row, 0 when the outbox is
 * empty. The one number that says "publishing is stuck" without reading logs:
 * it grows while rows accumulate and a dead broker is invisible to HTTP.
 */
export const outboxOldestUnpublishedSeconds = new Gauge({
  name: 'bkdash_outbox_oldest_unpublished_seconds',
  help: 'Age in seconds of the oldest unpublished outbox row (0 when empty).',
  registers: [METRICS_REGISTRY],
});

/**
 * Item image storage operations that failed. `operation` is the S3 action
 * (`put`, `sign`, `delete`); `reason` separates a deployment without MinIO
 * configured (`not_configured`) from an unexpected object-store error
 * (`error`). Error text is never a label (it can carry bucket/endpoint data
 * and is unbounded).
 */
export const itemImageStorageFailuresTotal = new Counter({
  name: 'bkdash_item_image_storage_failures_total',
  help: 'Failed item image storage operations, by operation and reason.',
  labelNames: ['operation', 'reason'] as const,
  registers: [METRICS_REGISTRY],
});

/**
 * Push sends that failed. `template` is the push template name and `reason`
 * separates a permanently dead FCM token (`permanent_token`, the device is
 * disabled) from any other provider failure (`provider_error`). Tokens and
 * device ids are never labels.
 */
export const pushSendFailuresTotal = new Counter({
  name: 'bkdash_push_send_failures_total',
  help: 'Failed push sends, by template and reason.',
  labelNames: ['template', 'reason'] as const,
  registers: [METRICS_REGISTRY],
});
