# Data retention policy

Owner: platform owner (business data owner: product owner). Review with
`docs/acceptance-checklist.md` section 5 before closing readiness.

The nightly `maintenance-*` CronJobs run `scripts/ops/maintenance.mjs` inside
each owning service image. The script deletes in batches of 5,000 rows, skips a
table a database does not have, and supports `--dry-run`. It runs with the
service's own `DATABASE_URL`, so a sweep can only touch the database that
service owns.

## Application tables

| Data | Where | Kept | Sweep |
| --- | --- | --- | --- |
| Published outbox events | `outbox_events` (every service database) | 30 days after `published_at` | `maintenance-<service>` at 03:10–03:45 |
| Unpublished outbox events | `outbox_events` | Never pruned; the outbox worker still owns them | not touched |
| Consumed-message dedupe rows | `processed_messages` | 14 days after `processed_at` | `maintenance-<service>` |
| Expired idempotency keys | `idempotency_keys` | Deleted at `expires_at` (24 h TTL) | `maintenance-<service>` |
| Expired refresh tokens | `refresh_tokens` (auth only) | Deleted at `expires_at` | `maintenance-auth` |
| Security events | `auth_events` (auth only) | 90 days after `created_at` | `maintenance-auth` |
| Notification delivery ledger | `notifications` (notification only) | 90 days after `created_at` for `SENT` and `FAILED` rows; `QUEUED`/`SUPPRESSED` rows are never pruned | `maintenance-notification` |
| Disabled push devices | `devices` (notification only) | 30 days after `updated_at` while `push_enabled = false` (dead FCM tokens or explicit opt-outs); re-registering re-enables the row before the sweep | `maintenance-notification` |
| Orphaned item/category images (MinIO) | private MinIO bucket `bkdash-item-images`, prefixes `items/` and `categories/` | 24-hour grace window after upload; deleted only when neither `items.image_key` nor `item_categories.image_key` references the object. MinIO only; a Supabase Storage bucket is not swept by this job | `maintenance-inventory` |
| Financial/audit documents | service tables, `audit_trail` | Not automatically pruned; kept for accounting and audit history | none |

The retention indexes (`outbox_events_published_at_idx`,
`processed_messages_processed_at_idx`, `idempotency_keys_expires_at_idx`,
`auth_events_created_at_idx`, `notifications_status_created_at_idx`) keep each
batched delete index-backed instead of scanning the whole table. See ADR-072
(`docs/adr/072-m6-maintenance-jobs.md`) for the decision and the verification
record (`docs/tasks/verification/m6.4-verification.md`). Notification rows still
in `QUEUED` or `SUPPRESSED` are deliberately kept: a queued row is in flight and
a suppressed row records an opt-out decision.

Push devices are disabled automatically when Firebase reports a permanent token
error (`messaging/registration-token-not-registered` or
`messaging/invalid-registration-token`); transient errors leave the device
enabled so a later notification can retry. The maintenance sweep only deletes
rows that have stayed disabled for the whole 30-day window, which gives a
re-registration (or an operator) time to re-enable the row.

Item and category images are uploaded to the private object store (Supabase
Storage when configured, otherwise MinIO) before an item or category
references their key, and replacing or clearing a stored image deletes the old
object on a best-effort basis. The inventory sweep catches the remaining MinIO
orphans (cancelled uploads, failed attaches, or a delete that never reached
MinIO): it lists `items/` and `categories/` under the bucket, ignores objects
younger than the 24-hour grace window so an upload waiting to be attached is
never removed, re-reads `items.image_key` and `item_categories.image_key` for
each delete batch immediately before deleting, and removes only unreferenced
keys. `maintenance-inventory` is the only maintenance job with the MinIO
credentials and network path; run it with `--dry-run` to see the
candidate/referenced/deleted counts without touching the bucket. When
inventory uses Supabase Storage the sweep has nothing to prune on MinIO;
remove unreferenced objects from the Supabase dashboard (see
`docs/runbooks/item-images-supabase.md`).

## Backups and broker definitions

The `postgres-backup` CronJob keeps seven daily `pg_dump -Fc` dumps and the
`rabbitmq-definitions-backup` CronJob keeps seven broker definition exports on
the `postgres-backup` claim. Older copies are pruned by the backup script.
Restore procedure: `docs/runbooks/backup-restore.md`.

## Logs and dead-letter queues

Container logs are kept by the cluster's log driver, not by this repository;
set the production cluster's log retention to at least 30 days and do not
treat logs as the audit record. Dead-letter messages stay in their per-service
DLQ until an operator decides to replay or drop them per `docs/runbooks/dlq.md`;
the `BkdashDlqNotEmpty` alert pages when a DLQ holds a message for 5 minutes.

## Manual sweep

```bash
# real run with the CronJob's own command (--outbox-days=30 etc.)
kubectl -n bkdash create job --from=cronjob/maintenance-sales maintenance-sales-manual
kubectl -n bkdash wait --for=condition=complete --timeout=10m job/maintenance-sales-manual
kubectl -n bkdash logs job/maintenance-sales-manual
```

To preview a sweep against one database, port-forward PostgreSQL, take that
service's `DATABASE_URL` from its pod environment, and run the script locally
with `--dry-run`:

```bash
node scripts/ops/maintenance.mjs --outbox-days=30 --processed-days=14 --idempotency --dry-run
```
