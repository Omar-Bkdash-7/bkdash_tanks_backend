# Failed backup

bkdash databases, RabbitMQ definitions and the item-image MinIO bucket are
backed up on a schedule to restore targets (`docs/runbooks/backup-restore.md`
names the CronJobs and restore drivers). A backup run can fail for many reasons:
missing credentials, disk full, wrong permissions, a database that is
restoring/locked, MinIO unreachable, or a backup script error.

This runbook covers detecting a failed backup, diagnosing the cause, and
recovering without losing the last good backup.

## What "failed backup" means here

- The scheduled backup job failed and wrote a failure record or log entry.
- Or a recent backup does not exist where it should, or is older than the
  expected window.
- Or a restore test (if you run them) failed.

A missing or stale backup is itself a failure, even if the job "succeeded" by
returning zero. Verify the artifact, not just the exit code.

## First check

1. Read the backup job logs for the failed run.
2. Identify:
   - which database (auth, domain, common, finance, inventory, hr, production,
     procurement, sales, notification, bkdash, gateway state if any);
   - where the backup was written (object store, volume, file path);
   - the error or the symptom (timeout, permission denied, disk full, lock);
   - whether the previous backup still exists and is intact.
3. If the previous backup is intact and within retention, you have time. If the
   previous backup is missing or stale, escalate faster — the restore plan now
   depends on an older or missing point.

## Common causes

- **Credential/secret missing or rotated.** The backup job cannot reach the
  database or the object store.
- **Disk full or quota exceeded.** The backup target is full.
- **Permissions wrong.** The backup user cannot read the database or write the
  target.
- **Database locked or restoring.** A restore, maintenance, or a crash left the
  database in a state that blocks the backup.
- **Network/timeout.** The backup target is unreachable or slow.
- **Script/config error.** A changed schema, a new database, or a config drift
  broke the job.

## What to do

### 1. Protect the last good backup

Before anything else, confirm the last known-good backup exists and is
readable. If the current run corrupted or partially wrote a backup, guard
against using it. Do not delete the last good backup until the new one is
verified.

### 2. Fix the cause

- missing credentials → restore the secret and retry;
- disk full → free space or expand the target, then retry;
- permissions → fix the role and retry;
- database locked → wait for the lock to clear or coordinate with whoever holds
  it, then retry;
- timeout/unreachable → fix the network/path, then retry;
- script/config error → fix the config or script, then retry.

### 3. Retry a full backup

Run a full backup for the affected database. If only one database failed, you
may not need to rerun the whole schedule, but confirm every database that
shares the same credential or target is still OK.

### 4. Verify the new backup

A backup that was written is not automatically a usable backup. Verify:

- the file/object exists at the expected path;
- it is the expected size/age;
- you can list or restore from it (a restore dry-run or a checksum/listing
  check, depending on the target);
- it is newer than the last good backup and covers the period you expect.

If you cannot verify it, treat it as not backed up.

### 5. If the backup cannot be fixed quickly

If the cause is not quickly fixable and you have no fresh backup:

- escalate to restore-from-last-good + accept the data gap, or
- take the system read-only if the gap is unacceptable, or
- schedule an emergency backup after the fix.

Do not pretend a failed backup is fine. A missing backup is a real exposure;
record it and act.

## Records to keep

- which database;
- which backup run failed;
- error or symptom;
- last good backup (path, time);
- what was fixed;
- whether the retry succeeded and was verified;
- any data gap accepted.

## Restore note

A failed backup is only half the story. The other half is whether you can
restore from the last good backup within the required window. If you cannot
restore, the backup is not good enough. Test restores on the schedule you
actually use; a backup that has never been restored is an assumption, not a
plan.

## Related

- `docs/runbooks/rotate-database-passwords.md`
- the backup job and restore target docs
