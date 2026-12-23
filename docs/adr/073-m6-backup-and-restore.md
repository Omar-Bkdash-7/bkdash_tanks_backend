# ADR 073 — Backup and restore

- Status: accepted
- Date: 2026-11-23
- Milestone: M6.5 (docs/tasks/m6.md)

## Context

M6.4's retention jobs deliberately delete rows: published outbox events after 30
days, processed messages after 14, expired idempotency keys and refresh tokens,
auth events after 90. Retention without a backup means a mistake becomes
permanent on a schedule. M6.5 asks for a daily `pg_dump` (custom format) of each
of the eight databases to a dedicated PVC, keeping seven copies, an export of
the RabbitMQ definitions, and a restore script into a fresh database.

Nothing in the cluster produced a backup until now; `deploy/compose/` mentions
one only as a command in its README.

## Decision

1. **`pg_dump` in custom format, one file per database per day**, on the
   `postgres-backup` PVC, named `<database>_<UTC date>.dump`, keeping the newest
   seven files per database. Custom format (`-Fc`) restores selectively and
   compresses; plain SQL would not let us restore one table later.

   The alternative — WAL archiving and point-in-time recovery — is the right
   answer for a production stage and the wrong size for a kind cluster: it needs
   a base backup, an archive volume and a recovery target, none of which this
   milestone can verify end to end. Custom-format dumps restore into a fresh
   database today, which is exactly the check M6.5 defines.

2. **One CronJob loops over the eight databases** instead of eight CronJobs: the
   dump is one command per database against one server, and a single Job's log
   is one record of whether all eight succeeded. A failure does not stop the
   other dumps — every database is attempted, the failures are named at the end
   and the Job exits 1.

3. **`.partial` + rename.** A dump is written to `<file>.partial` and renamed
   only when `pg_dump` exits 0, so an interrupted run can never leave a
   truncated file that looks like a backup. Retention is by count, not by date:
   seven files stay even if a day was missed, which a date filter would not do.

4. **The dumps run as the `postgres` superuser.** A backup has to see every
   table regardless of grants. A production stage would use a dedicated role
   with `pg_read_all_data` and `pg_read_all_settings`; that role and its
   credential are stage work, not a narrower dump.

5. **The backup volume is a PVC, not an object store.** It survives pod
   restarts and node reboots, which is what "backup" has to mean here. It does
   not survive the cluster, so the honest statement in the runbook is: this
   protects against data mistakes, not against losing the node's disk. Off-host
   copies and snapshots belong to the production stage.

6. **RabbitMQ definitions are exported too.** The messages are transient; the
   topology (exchanges, queues, bindings, users, vhosts, policies) is
   configuration that lives nowhere else. `GET /api/definitions` returns exactly
   the document the management API imports back, so a restore is one POST. The
   export is a small Node script in the notification image (every service image
   carries Node; no client has to be installed) and it writes to the same
   volume with the same keep-7 rule.

7. **Restore always targets a fresh database.** `restore.sh` refuses a target
   equal to the source, drops and recreates the target, and runs `pg_restore`
   without `--no-owner` so objects come back owned by `<source>_user` with their
   grants. Restoring *over* a live database is a separate, deliberate act — the
   runbook describes it as a rename, not as this script.

8. **Redis is intentionally not persisted.** It holds OTP handoffs, rate-limit
   counters and short-lived caches; losing it costs a user one new OTP, not
   data. `appendonly` is on for the dev stack's convenience, but no backup
   captures it and a restore does not need it.

## Consequences

- Seven daily copies of eight databases plus seven definitions files fit the 2
  Gi claim for a long time at dev sizes (all eight dumps together are about
  290 KB today); the 7-day window is the limit that matters, not the volume.
- A restore is proven by comparing row counts and customer balances, which
  catches a dump that restored "successfully" but incompletely — the runbook
  makes that comparison a step, not an optional check.
- The dump runs at 02:15 and the definitions export at 02:50, before the 03:10
  retention sweeps: a backup never races a sweep in the same minute, and the
  ReadWriteOnce volume never has two writers.
- `kubectl create job --from=cronjob/postgres-backup` is the manual path the
  runbook documents; it is the same path M6.4 verification uses.

## Note (2026-12-23)

Item images in MinIO are not part of this backup. MinIO has its own StatefulSet
data claim, but no snapshot, copy or restore path; a temporary image-backup
implementation was reverted, so only the PostgreSQL dumps and RabbitMQ
definitions are backed up. See `docs/runbooks/backup-restore.md`.
