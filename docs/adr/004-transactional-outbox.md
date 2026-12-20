# ADR-004: Transactional Outbox, Idempotent Consumer and the RabbitMQ ≥ 4.3 Queue Policy (M0.8)

## Status

Accepted (amended 2026-12-20 for backend reliability audit item 1.3)

## Context

M0.8 closes the reliability gap between a service's database and its broker:
domain events must commit **together with the state change that caused them**
(one-transaction rule, docs/design/13-flows.md), delivery over AMQP is
**at-least-once**, and consumers must apply each delivered event **exactly
once**. The task builds on M0.6's common tables (`outbox_events`,
`processed_messages` — `docs/design/03-common-tables.md`) and M0.7.1/2's
messaging (envelope contracts, topology, `EventPublisher` with confirms,
`EventConsumer` with retry/DLQ). The design sketch lives in
`docs/design/16-libs.md` ("outbox", "idempotent consumer"). During the
integration verification of this milestone we also discovered that **RabbitMQ
4.3 forbids the declaration style one of the M0.7.2 helpers used**, which is
recorded here because it constrains every future queue declaration in the
codebase.

## Decisions

### 1. `libs/outbox` is Prisma-free over the structural `RawSqlClient` / `RawSqlTransactionalClient`

Same precedent as the `SequencerClient` of `nextDocNo` (ADR-002 §7): the
library cannot import a per-service generated Prisma client, so it types the
few raw primitives it needs structurally —

```ts
interface RawSqlClient {
  $queryRawUnsafe(query, ...values): PromiseLike<Record<string, unknown>[]>;
  $executeRawUnsafe(query, ...values): PromiseLike<number>;
}
interface RawSqlTransactionalClient extends RawSqlClient {
  $transaction<R>(fn: (tx: RawSqlClient) => Promise<R>,
    options?: { maxWait?: number; timeout?: number }): Promise<R>;
}
```

The real `Prisma.TransactionClient` satisfies both interfaces, so services
hand in their own client (`prisma` as-is, or a narrower typed variant) — same
connection, same transaction. This keeps `libs/outbox` reusable by all eight
domain services with zero Prisma dependency.

### 2. `OutboxService.add(tx, event, scope)` — the one-transaction rule, fail-fast

- `add` runs **inside the caller's business transaction**: state change and
  outbox row commit atomically or not at all (the local-commit/broker-publish
  gap is closed by the worker, §3).
- **`scope` is required** `{ aggregateType, aggregateId }` — the columns are
  `NOT NULL` in `outbox_events`, so a caller who cannot name the aggregate has
  no business writing an event. Guards: aggregate type 1..40 chars (VarChar(40)),
  aggregate id a UUID; envelope validated by `eventEnvelopeSchema.parse`
  **before any SQL is executed** so a bad event can never commit.
- **Row `id` = event `id`** (the caller-settable column reserved in the schema,
  ADR-002 §2) — consumers dedupe on the message id naturally.
- `headers` JSON carries `{ correlationId, actor, causationId? }`
  (03-common-tables.md); the INSERT uses explicit casts
  (`$1::uuid … $6::jsonb $7::jsonb $8::timestamptz`) and insists the statement
  affected **exactly 1 row**.
- The INSERT is wrapped in a data-modifying CTE that also calls
  `pg_notify('bkdash_outbox_events', '')` for the inserted row:
  `WITH inserted AS (INSERT ... RETURNING id) SELECT pg_notify($9::text, '') FROM inserted`.
  `NOTIFY` is transactional in Postgres: delivery happens only on commit and
  is discarded on rollback, so a wakeup never exposes an uncommitted row. The
  channel is a bind parameter (`$9`), never interpolated text, and the CTE
  still returns row count 1 to the exactly-once guard.

### 3. `OutboxWorker` — event-driven wakeups, leased claims and parallel confirms

*Amended for audit 1.3: the original worker held one interactive transaction
and row locks across broker confirms. That coupled database connections and
locks to broker latency; the worker now leases rows with one short statement,
publishes outside any transaction and wakes on Postgres `LISTEN`/`NOTIFY`.*

**Wakeups and safety poll.** The worker accepts an optional
`OutboxWakeupSource`. Production wiring (`PostgresOutboxWakeup`, constructed
in all seven outbox runners from the service's own `PrismaService.connectionString`)
opens one dedicated `pg.Client`, runs `LISTEN bkdash_outbox_events`, and calls
the worker on matching `notification` events. Listener connection failures and
unexpected ends are reported through `onError` and reconnect with exponential
backoff (1 s base, 30 s cap, reset after a successful `LISTEN`); each
successful `LISTEN` triggers one catch-up wake for rows committed while the
listener was down. `stop()` clears timers and caps `client.end()` at 1 s.
`start()` never blocks or throws for a failed listener; polling continues.

The worker still runs a safety poll so a missed notification or direct SQL
insert cannot strand a row. When a wakeup source is configured, idle empty
drains back off exponentially from `pollIntervalMs` (default 1 s) up to
`maxPollIntervalMs` (default 30 s); any work, notification or retry resets the
backoff. Without a wakeup source the poll stays at `pollIntervalMs` (constant
polling is the only latency bound). A notification that arrives during a drain
starts the next drain immediately. After a **full** batch the loop yields once
with `setImmediate` and claims again immediately, so a backlog drains without
sleeping through the poll interval.

**Short-lived claims.** Each drain claims due rows in one statement (an
implicit single-statement transaction — no `$transaction`, and no database
transaction or row lock is held across broker confirms):

```sql
WITH due AS (
  SELECT id
  FROM outbox_events
  WHERE published_at IS NULL
    AND (next_attempt_at IS NULL OR next_attempt_at <= now())
  ORDER BY occurred_at
  LIMIT $1
  FOR UPDATE SKIP LOCKED
)
UPDATE outbox_events AS claimed
SET next_attempt_at = $2::timestamptz
FROM due
WHERE claimed.id = due.id
RETURNING claimed.id, claimed.aggregate_type, claimed.aggregate_id,
          claimed.type, claimed.version, claimed.payload, claimed.headers,
          claimed.occurred_at, claimed.attempts
```

- `next_attempt_at` doubles as the claim lease deadline
  (`claimLeaseMs`, default 30 s). While leased the row is invisible to other
  workers; a crash releases it only when the lease expires. An expired-lease
  redelivery is safe because consumers are idempotent (§4).
- Completion and failure updates are **lease-fenced**: they require
  `published_at IS NULL AND next_attempt_at = $leaseUntil`. A worker whose
  broker round-trip outlived its lease cannot overwrite a newer claim or a
  newer publication.
- `batchSize` is validated as `1..200` (default 50); claim SQL order is
  restored by sorting on `occurred_at` after `RETURNING` (which has no defined
  order).
- Rows are mapped through explicit snake_case mapping plus
  `eventEnvelopeSchema.parse`; the `producer` is the first segment of `type`.
  A corrupted row goes through the failure path instead of killing the batch.

**Parallel confirms.** Claimed rows are grouped by `(aggregate_type,
aggregate_id)`. Rows of one aggregate confirm sequentially in `occurred_at`
order (preserving causal order); up to `publishConcurrency` distinct aggregate
groups (default 8, validated `1..32`) may be in flight at once. Each row is
published with confirm first and marked published second: a crash between the
two is safe (redelivery after the lease; consumers dedupe). On failure the
worker increments `attempts`, records `last_error`, and sets `next_attempt_at`
to the host clock plus the backoff ladder **5 s, 30 s, 5 min, 30 min, 2 h**
(clamped, test-configurable). The loop always sleeps at most until the
earliest retry deadline, even when the safety poll has backed off.

Load-bearing invariants now:

- A single statement leases rows; concurrent workers never claim the same row
  while its lease is live (`FOR UPDATE SKIP LOCKED` + `next_attempt_at`), and
  each row is confirmed and marked by at most one live lease.
- No connection, transaction or lock waits on the broker. The trade-off is
  at-least-once publish after lease expiry/crash, absorbed by idempotent
  consumers.
- `attempts` counts failures only; `next_attempt_at` uses the host clock while
  Postgres `now()` only filters due rows.
- `stop()` wakes a sleeping loop, stops the wakeup source, lets the in-flight
  drain finish and waits for the loop to exit.

### 4. `IdempotentConsumer` — dedupe insert and effect in one transaction

Extends `EventConsumer` (manual ack, prefetch 10, delay-queue retries, DLQ of
M0.7.2) and overrides `handleEnvelope` to run **one interactive transaction**
(15 s timeout default):

```sql
INSERT INTO processed_messages (consumer, message_id)
VALUES ($1::varchar, $2::uuid)
ON CONFLICT (consumer, message_id) DO NOTHING
```

- **0 rows affected ⇒ duplicate delivery**: skip the effect entirely and ack —
  never retried, never DLQed.
- **1 row affected ⇒ run the effect** (`apply(tx, envelope)`) in the *same*
  transaction. Commit publishes both the dedupe row and the effect atomically;
  a failure rolls **both** back, so the retry (M0.7.2's delay queues → DLQ
  machinery, inherited for free) arrives as a clean first application.
- The `consumerName` (e.g. `inventory-stock`) is part of the dedupe key and
  persisted in `processed_messages.consumer` (VarChar(80)); it is validated
  (1..80) at construction so a mismatch fails at boot, not at the first
  message.

### 5. RabbitMQ ≥ 4.3: transient non-exclusive queues are refused — all queues are durable or exclusive

While verifying M0.8's integration suite, **every RPC test of the M0.7.2
suite failed with 10 s timeouts**, and a minimal direct reply-to roundtrip
probe (outside testcontainers) failed the same way with:

```
Connection closed: 541 (INTERNAL-ERROR) with message
"INTERNAL_ERROR - Feature `transient_nonexcl_queues` is deprecated.
By default, this feature is not permitted anymore. …"
```

RabbitMQ 4.2 deprecates **transient (non-durable) non-exclusive queues** and
4.3 **closes the connection** that declares one. `RpcServer.serve` declared
`assertQueue(queue, { durable: false })` — which also contradicted
16-libs.md's own *"Queues are durable classic queues locally"*. Fixed to
`durable: true`; the RPC suite then passes (probe + 5 integration tests on the
real `rabbitmq:4.3-management-alpine`).

Rule for every future queue declaration in this repo: **durable or exclusive
— never a transient non-exclusive queue**. (Quorum queues stay optional
hardening per 16-libs.md.) Unchanged and verified: direct reply-to works as
documented on 4.3 with a durable request queue; the reply-to pseudo-queue
requires the client's consumer to be `noAck: true` and non-persistent
publishes.

## Consequences

- Domain services must **never publish domain events directly**: the business
  transaction calls `OutboxService.add(tx, event, scope)`; the worker publishes.
- Consumers that must apply exactly once extend `IdempotentConsumer` with a
  **stable consumerName** (changing it silently dedupes from scratch — treat
  it as part of the API surface).
- The worker never holds a transaction or row lock across broker confirms:
  claims are short `FOR UPDATE SKIP LOCKED` statements with a lease deadline,
  confirms are bounded parallel across aggregates, and retries/expired leases
  guarantee at-least-once publish. Duplicates are expected and handled by the
  idempotent consumers.
- Each outbox service runs one dedicated Postgres `LISTEN` connection per
  worker; notifications only wake workers on the same database, and a missed
  notification is covered by the backed-off safety poll.
- Outbox runners accept the database URL via `PrismaService.connectionString`;
  without a wakeup source (tests/manual callers) the worker polls at
  `pollIntervalMs`.
- `processed_messages` (and `outbox_events` without a retention job) grow
  unbounded — retention/cleanup is deferred to an ops milestone; the partial
  index keeps `outbox_events` scans cheap meanwhile.
- Every new queue (event queues, delay queues, DLQs, RPC queues) must be
  declared durable (or exclusive) — RabbitMQ 4.3 hard-fails otherwise.
- The M0.7.2 verification checkbox (7.2) ships un-checked in the spec file;
  its code and verification ride this milestone's gates.

## References

- `docs/design/16-libs.md` (outbox, idempotent consumer; "queues are durable classic queues")
- `docs/design/03-common-tables.md` (`outbox_events`, `processed_messages`)
- `docs/design/12-events.md` (envelope, retry policy, confirms)
- `docs/tasks/m0.md` (M0.8 scope), `docs/tasks/m0.8-verification.md` (real output)
- `docs/adr/002-prisma-pattern.md` §7 (structural client precedent), `docs/adr/003-libs-common-testing.md` (lib wiring)

---

**Date**: 2026-11-04
**Participants**: implementation session, lab owner (approval)
