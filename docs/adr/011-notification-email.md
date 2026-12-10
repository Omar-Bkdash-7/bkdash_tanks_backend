# ADR-011: The notification service — the ephemeral OTP command, redaction discipline and the delivery ledger (M1.3)

## Status

Accepted

## Context

M1.3 builds `notification`, the service that sends email and records every
delivery (`notifications` ledger in `bkdash_notification`). Its first
mandatory flow is the one ephemeral command of the whole catalog:
`notification.otp.send`, sent by `auth` to `notification` with **a TTL equal
to the code lifetime, no outbox and no DLQ** (docs/design/12-events.md, last
paragraph). The task fixes the WHAT (Mailpit SMTP via nodemailer, Handlebars
`OTP_LOGIN`/`WELCOME` templates in Arabic RTL and English, the
`(sourceEventId, template, toAddress)` unique key, code redacted from logs,
`notifications.params` never containing the code) — the decisions below
resolve the shape of the transport, the consumer, the dedup semantics and the
redaction mechanics. M1.4 will publish the command from `auth` and is
expected to consume only this contract, not these internals.

## Decisions

### 1. The ephemeral command is not an event — a separate contract and transport

`12-events.md`'s last paragraph is read as law: the OTP command bypasses the
entire event machinery. Concretely:

- `libs/contracts/src/commands.ts` declares `OTP_SEND_COMMAND =
  'notification.otp.send'` and a **zod command schema** (`code` digits 4–10,
  `toAddress` ≤ 254, `locale` ar/en, `ttlSeconds` int 1–3600 default 300,
  `correlationId` uuid, optional `sourceEventId`). A command is NOT an event:
  no envelope, no `version`, no event-type union — schemas, not envelope
  contracts.
- `libs/messaging/src/ephemeral.ts` transports it: `publishEphemeralCommand`
  publishes on the **default exchange** (the routing key IS the queue name)
  with a per-message `expiration` (the TTL-queue mechanism) and
  `persistent: false` — a broker crash losing it is acceptable because the
  TTL makes it worthless moments later. `assertEphemeralQueue` asserts the
  queue **durable** (the definition survives a broker restart) but holding
  transient messages, with no DLX.
- TTL validation happens before publish (`RangeError` on a non-positive or
  fractional `ttlMs`) so a bad lifetime fails at the sender, not as a
  silently-immortal message.

### 2. The consumer's error policy: one chance, ack + drop, no DLQ, no retry

`EphemeralCommandConsumer<T>` (abstract base in `libs/messaging`) mirrors the
`EventConsumer` discipline (manual ack, prefetch 10, parse→handle→ack) with
the ephemeral error policy: a parse failure or a handler failure is logged,
**acked and dropped** — never nacked, never requeued, never dead-lettered.
A TTL-queue command is worth at most one processing chance, and a poison
payload would otherwise spin forever. The row of record keeps the failure
(`status = FAILED`, `lastError` filled) for review; review humans, not the
broker, decide what happens next. Parse and handle are caught **separately**
so an error is attributed to the right phase.

This is the deliberate exception to design rule 4 ("a failed send is retried
with backoff"): the ephemeral rules of `12-events.md` override for the OTP
command. Event-driven notifications (M1.4+ consumers of
`sales.customer.approved.v1` and friends) ride the **M0.7.2 delay-queue
backoff** — their failures nack through the delay exchanges exactly like
every other event consumer, and `NotificationService.deliver` rethrows after
marking FAILED so those redeliveries increment `attempts`.

### 3. Redaction: the code exists only in the rendered email

The code travels in the command payload and is interpolated into the
rendered `OTP_LOGIN` body — and nowhere else:

- `notifications.params` persists the **validity window only**
  (`{"ttlMinutes": 5}`); a defensive tripwire in `deliver` rejects any params
  object containing a `code` key.
- Log lines carry `correlationId` as the trace key — never the code, never
  the recipient address (live PII, and it is on the row anyway).
- Two content-echo hazards are closed explicitly: V8's `JSON.parse`
  `SyntaxError` quotes a snippet of the input (which for this command IS the
  code), so the base class replaces such errors with fixed text
  (`'invalid JSON payload'`); zod issue texts may embed input values, so the
  consumer's parse summarizes issues as `code:path` pairs only.
- Error text stored in `lastError` or logged is capped at 500 chars.
- Unit tests assert the negative: every captured log line and row is grepped
  for the code and the address — zero hits, while the rendered email body
  shows the code.

### 4. Dedup: the unique key guards event-driven sends, not ad-hoc OTPs

The design's unique `(sourceEventId, template, toAddress)` prevents duplicate
sends — for notifications that originate from an **event** (at-least-once
broker redelivery of `sales.customer.approved.v1` etc.). The semantics:

- Rows **with** a `sourceEventId`: a redelivery that finds the row already
  `SENT` skips (`notification.duplicate_skipped`); a redelivery of a
  FAILED/QUEUED row adopts the same row and increments `attempts`.
- Rows **without** a sourceEventId (every OTP request): **never deduped** —
  Postgres treats NULLs as distinct, and so do we. Two login requests are
  two emails, even to the same address minutes apart. Suppressing the second
  would lock a human out of their own account.

An attempt is created at `attempts = 1` (`QUEUED`), then marked `SENT` (with
`providerMessageId`, `sentAt`) or `FAILED` (with capped `lastError`).

### 5. Templates in code, rendered by a pure function; RTL via the document, LTR isolation for the code

`apps/notification/src/mail/templates.ts` holds exactly `TEMPLATE_NAMES =
['OTP_LOGIN', 'WELCOME']` with Arabic and English variants; the template is
chosen by the user's `locale` (design rule 2). `renderNotification(template,
locale, params)` is pure — the service can render straight from the ledger
row. The HTML shell sets `<html dir="rtl|ltr" lang="ar|en">` so MUAs lay the
whole document out without per-element hacks; the OTP code renders
LTR-isolated (`direction:ltr; unicode-bidi:isolate`) so digits are not
reordered inside the RTL text. Handlebars' auto-escaping is asserted by a
spec (`<script>` in a WELCOME name arrives escaped). Unknown templates throw
`RangeError`, ill-typed params throw `TypeError` — a bad row fails loudly
instead of sending a half-empty message.

### 6. Opt-in wiring (the M0.6 pattern); the broker is a lifecycle concern

`AppModule.forRoot({config, logger, notification?, prismaUrl?, rabbitUrl?})`
provides the notification stack (PrismaModule, `Mailer`, `NotificationService`)
only when its environment is passed, so bare boots (the generated e2e, unit
tests) work without any DB/broker. `rabbitUrl` requires the notification
config — a consumer without a ledger is a misconfiguration, not a degraded
mode. `OtpCommandRunner` is a lifecycle hook: `onApplicationBootstrap`
connects amqplib, starts the consumer (asserting its durable queue
idempotently), and `onApplicationShutdown` stops and closes;
`main.ts` calls `enableShutdownHooks()`. The pino logger injects through the
global `LOGGER` token (pino's `Logger` is an interface — not a runtime DI
token), and `NotificationService` injects `PrismaService` by value import
(Nest resolves classes at runtime; `import type` is erased).

`loadNotificationConfig` validates `NOTIFICATION_DATABASE_URL`,
`NOTIFICATION_RABBITMQ_URL` and the optional `NOTIFICATION_SMTP_*` overrides
with the same aggregated fail-fast as `loadConfig`. The credential pair chooses
the transport: both `NOTIFICATION_SMTP_USER` and `NOTIFICATION_SMTP_PASSWORD`
non-empty selects SMTP with the Gmail submission defaults
(`smtp.gmail.com:587`, sender = the account); every other case — including
empty Compose values and a half pair — uses Mailpit (`localhost:1025`,
`no-reply@bkdash.local`). `NOTIFICATION_MAILPIT_HOST` names the Mailpit service
in compose and Kubernetes, so a deployment never has to pin an SMTP host that
would override the Gmail default. The DB URL accepts **both** `postgres://`
and `postgresql://` schemes — Testcontainers returns the former, compose the
latter.

### 7. Mailer behind a seam; Mailpit pinned everywhere

`Mailer` wraps one nodemailer transport and selects AUTH plus mandatory
STARTTLS from the configured credentials (`secure: false` for Mailpit and
Gmail 587; implicit TLS on 465). Tests fake `send` without SMTP. Mailpit is pinned
**v1.33.1** in `libs/testing` (`startMailpit`, GenericContainer with ports
1025 SMTP / 8025 REST API), in `deploy/compose/.env(.example)`
(`MAILPIT_VERSION`), and nowhere uses `latest` — the steering rule. The
k8s base (`deploy/k8s/base/notification`) is the M0.10.1 generated manifest
set, unchanged in shape.

### 8. Dependencies (one-line justifications)

- `nodemailer@^10.5.0` (runtime) — the task mandates SMTP through
  nodemailer; rolling SMTP by hand on raw sockets is a protocol project, not
  a dependency-sized decision.
- `handlebars@^4.7.10` (runtime) — the task mandates Handlebars templates;
  auto-escaping is the security property we test for.
- `@types/nodemailer` (dev) — types for the above.
- `testcontainers@^12.2.1` (dev) — `startMailpit` needs a container client;
  it is already the testing-lib convention (postgres/redis/rabbitmq).

## Consequences

- M1.4 publishes `notification.otp.send` from `auth` with exactly the
  contract of `libs/contracts/src/commands.ts` and a per-message TTL equal
  to `AUTH_OTP_CODE_TTL_SECONDS`; nothing else changes.
- Event-driven notifications (design rule 3, staff alerts) will consume
  their events through `EventConsumer` + delay queues and resolve recipients
  via the `auth.users.by-permission` RPC — the `deliver` entry point and the
  ledger already support that flow.
- The `(sourceEventId, template, toAddress)` unique key is enforced by the
  database (migration `20261111131736_init`) and read-before-write in the
  service; a true concurrent duplicate insert would still throw — the
  intended sharp edge, surfaced rather than hidden.
