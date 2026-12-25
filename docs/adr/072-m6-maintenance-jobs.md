# ADR 072 — Maintenance CronJobs and retention

- Status: accepted
- Date: 2026-11-23
- Milestone: M6.4 (docs/tasks/m6.md)

## Context

The platform keeps three structural tables in every database, and nothing was
deleting from them (03-common-tables.md says "cleaned by a CronJob" and leaves
the job to M6):

- `outbox_events` — one row per domain event, published or not;
- `processed_messages` — one row per consumed event per consumer (dedupe);
- `idempotency_keys` — one row per `Idempotency-Key`, with an `expires_at`.

Auth adds `refresh_tokens` (rotated and expired rows accumulate) and
`auth_events` (the security trail). Separately, the milestone asks for a daily
email to the owner, and for the paidAmount reconciliation on the supplier side
(the customer side is M4's `sales.invoices.reconcile`; the stuck-invoice and
stuck-return monitors already exist as RPC CronJobs).

## Decision

1. **One retention script, one CronJob per database.**
   `scripts/ops/maintenance.mjs` connects with the service's own
   `DATABASE_URL`, prunes in bounded batches (5,000 rows per statement), skips a
   table the database does not have, and supports `--dry-run`. The CronJob runs
   it inside the owning service's image, so a sweep can only touch the database
   that service owns.

   The alternative — an RPC per service — would have added a queue and a
   handler to eight runners to delete rows from tables whose shape the platform
   already fixes. The tables are structural, not service logic; the script is
   the maintenance equivalent of the migration Job, which already runs against
   each database directly.

2. **Retention numbers, with the reason each one is safe:**

   | table | kept | why |
   | --- | --- | --- |
   | `outbox_events` (published) | 30 days | a month of "what did we publish" for debugging; unpublished rows are never touched, so the outbox worker cannot lose work |
   | `processed_messages` | 14 days | a retry ladder ends in 2 h; 14 days is far beyond any redelivery the broker can produce |
   | `idempotency_keys` (expired) | deleted at `expires_at` | 03 defines a 24 h key; an expired key is already treated as absent |
   | `refresh_tokens` (expired) | deleted at `expires_at` | a token past its lifetime can never be presented, rotated or revoked again |
   | `auth_events` | 90 days | the security trail's window; the auth database alone |
   | `notifications` (`SENT`/`FAILED`) | 90 days after `created_at` | the notification database alone; `QUEUED` is in flight and `SUPPRESSED` records an opt-out decision, so neither is pruned |
   | `devices` (`push_enabled = false`) | 30 days after `updated_at` | dead tokens are disabled on permanent FCM errors; the delay lets a re-registration re-enable the row, and only rows that stayed disabled are pruned |
   | item and category images (MinIO `items/` and `categories/` prefixes) | 24-hour grace window; only keys neither `items.image_key` nor `item_categories.image_key` references | an upload is attached by a later request, so young objects are never candidates; the sweep cleans up cancelled uploads and best-effort deletes that missed the object store |

   Every service sweeps the first three; auth adds the next two and notification
   adds the ledger and disabled-device sweeps. Inventory adds the object-store
   orphan sweep, the only maintenance pass that reaches beyond its database; its
   CronJob alone carries the MinIO credentials and the network path to MinIO.

3. **The schedule is staggered** (03:10–03:45 by service, one per five
   minutes) so eight sweeps do not hit PostgreSQL on the same tick.

4. **The supplier reconciliation is a CronJob, not a new job type.**
   `procurement.suppliers.reconcile` already exists and is idempotent; the
   CronJob calls it hourly at :27 with the same `rpc-call.mjs` transport as the
   sales sweeps (:17). The customer side stays where M4 put it.

5. **The daily summary reads two databases directly, from the notification
   image.** `scripts/ops/daily-summary.mjs` queries sales (today's confirmed
   invoices, overdue receivables) and inventory (balances below
   `items.min_stock_level`), and sends one message through the same transport
   the notification service uses (Mailpit by default, SMTP with credentials).
   The image already owns SMTP and the job needs no
   gateway, token or new service. The recipient is `BOOTSTRAP_ADMIN_EMAIL` from
   the `bkdash-auth` Secret: the owner is the address the platform was seeded
   for, and it already lives in a Secret.

6. **Every CronJob: `concurrencyPolicy: Forbid`, history 3/3,
   `ttlSecondsAfterFinished`, `backoffLimit: 1`.** `Forbid` is the overlap
   guarantee: a second tick while a run is active is skipped, not queued.

## Consequences

- A first run on a large table does several statements instead of one long
  transaction; each batch is its own statement, so a crash leaves the table
  consistent and the next run continues.
- Deleting published outbox rows after 30 days gives up the ability to
  republish a month-old event from the table. That is the point of the
  retention window; replay of older events needs a backup (M6.5).
- The daily summary is a read-only consumer of two schemas: a column rename in
  either service breaks the job visibly (exit 1) rather than silently.
- Retention is not backup: these jobs delete rows a restore would still need
  within the window. M6.5's `pg_dump` is the separate answer.
- The summary's numbers use the sales and inventory schemas' own definitions
  (invoice `status = CONFIRMED`, `due_date < CURRENT_DATE`), so it never
  re-derives a balance the platform computes elsewhere.
