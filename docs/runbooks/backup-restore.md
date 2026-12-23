# Backup and restore

M6.5. The cluster keeps seven daily copies of every database and of the RabbitMQ
definitions on the `postgres-backup` claim, and seven daily snapshots of the
item-image bucket on the `minio-backup` claim. This runbook covers checking
them, taking one by hand, and restoring.

## What exists

| Piece | Where | Schedule |
| --- | --- | --- |
| `postgres-backup` CronJob | `deploy/k8s/base/postgres/postgres-backup-cronjob.yaml` | 02:15 daily |
| `minio-backup` CronJob | `deploy/k8s/base/minio/backup-cronjob.yaml` | 02:35 daily |
| `rabbitmq-definitions-backup` CronJob | `deploy/k8s/base/rabbitmq/definitions-backup-cronjob.yaml` | 02:50 daily |
| `postgres-backup` PVC (2 Gi) | `deploy/k8s/base/postgres/backup-pvc.yaml` | — |
| `minio-backup` PVC (10 Gi) | `deploy/k8s/base/minio/backup-pvc.yaml` | — |
| dump script `backup.sh` | ConfigMap `postgres-backup` (source: `deploy/k8s/base/postgres/backup.sh`) | — |
| restore script `restore.sh` | same ConfigMap | — |
| image backup script `backup.sh` | ConfigMap `minio-backup` (source: `deploy/k8s/base/minio/backup.sh`) | — |
| image restore script `restore.sh` | same ConfigMap (source: `deploy/k8s/base/minio/restore.sh`) | — |
| host driver `restore-database.sh` | `scripts/ops/restore-database.sh` | — |
| host driver `restore-minio.sh` | `scripts/ops/restore-minio.sh` | — |

Files on the volumes:

```
/backups/bkdash_sales_2026-11-23.dump                          custom format, pg_dump -Fc
/backups/rabbitmq-definitions-2026-11-23.json                  GET /api/definitions
/backups/minio/2026-12-23/bkdash-item-images/items/<id>.<ext>  full daily image snapshot
```

Seven files per database, seven definitions files and seven item-image snapshot
directories are kept; the oldest of each is deleted at the end of each run. The
item-image backup is a full daily copy rather than a mirror of the current
bucket, so a deletion in MinIO is never propagated into older snapshots.

## Check that last night's backup exists

```bash
kubectl -n bkdash get jobs | grep -E 'postgres-backup|rabbitmq-definitions|minio-backup'
kubectl -n bkdash logs job/postgres-backup-<suffix> | head -20
kubectl -n bkdash logs job/minio-backup-<suffix> | head -20
```

The database log prints one `dumped <database> -> <file> <bytes>` line per
database, then `backups in /backups:` with sizes. A failed database appears as
`FAILED <database>` and the Job's status is `Failed`. The image log prints one
`<source> -> <snapshot>` line per copied object, then `backups in
/backups/minio:` with the retained snapshot dates. Before the first image upload
the bucket does not exist and the log says `bucket bkdash-item-images does not
exist yet; nothing to back up`; that exit 0 is expected, not a failure.

## Take a backup now

```bash
kubectl -n bkdash create job --from=cronjob/postgres-backup backup-manual-$(date -u +%s)
kubectl -n bkdash create job --from=cronjob/minio-backup images-manual-$(date -u +%s)
kubectl -n bkdash create job --from=cronjob/rabbitmq-definitions-backup defs-manual-$(date -u +%s)
```

All three are safe to run at any time; `concurrencyPolicy: Forbid` only stops
the next scheduled run from overlapping, manual Jobs are independent. A rerun on
the same UTC day replaces that day's image snapshot only after the new mirror
succeeds.

## Look at the volume

```bash
kubectl -n bkdash run backup-ls --rm -it --restart=Never \
  --image=docker.io/library/postgres:18-alpine \
  --overrides='{"spec":{"containers":[{"name":"backup-ls","image":"docker.io/library/postgres:18-alpine","command":["ls","-lh","/backups"],"volumeMounts":[{"name":"b","mountPath":"/backups"}]}],"volumes":[{"name":"b","persistentVolumeClaim":{"claimName":"postgres-backup","readOnly":true}}]}}'
```

The claim is `ReadWriteOnce`: on a multi-node cluster this pod must land on the
node that already holds it, or the mount stays pending. On the kind cluster
there is one node. To look at the image snapshots, run the same shape against
the `minio-backup` claim:

```bash
kubectl -n bkdash run backup-images-ls --rm -it --restart=Never \
  --image=docker.io/library/postgres:18-alpine \
  --overrides='{"spec":{"containers":[{"name":"backup-images-ls","image":"docker.io/library/postgres:18-alpine","command":["ls","-lh","/backups/minio"],"volumeMounts":[{"name":"b","mountPath":"/backups"}]}],"volumes":[{"name":"b","persistentVolumeClaim":{"claimName":"minio-backup","readOnly":true}}]}}'
```

## Restore one database into a fresh copy

This never touches the source database. The target is created empty, owned by
`<source>_user`, and filled from the newest dump:

```bash
scripts/ops/restore-database.sh bkdash_sales
# -> restoring newest bkdash_sales dump into bkdash_sales_restore_20261123...
```

Options: `--into <name>` picks the target, `--dump /backups/<file>` picks a
specific dump, `--keep` leaves the pod behind (then
`kubectl -n bkdash logs pod/<pod>` / `kubectl exec`).

The script starts a short-lived pod that mounts the volume read-only and runs
`restore.sh`; it waits for the pod to succeed, prints the log and deletes the
pod.

### Prove the restore is complete

Row counts for every table, then the customer balances (the sales ledger is the
number that matters to the business):

```bash
for db in bkdash_sales bkdash_sales_restore_20261123120000; do
  q=$(kubectl -n bkdash exec postgres-0 -- psql -U postgres -d "$db" -t -A -c \
    "SELECT string_agg(format('SELECT %L, count(*) FROM %I', tablename, tablename), ' UNION ALL ')
       FROM pg_tables WHERE schemaname = 'public'")
  kubectl -n bkdash exec postgres-0 -- psql -U postgres -d "$db" -t -A -c "$q" > "/tmp/counts-$db.txt"
  kubectl -n bkdash exec postgres-0 -- psql -U postgres -d "$db" -t -A -F'|' -c \
    'SELECT customer_id, currency, sum(amount) FROM customer_ledger_entries GROUP BY 1,2 ORDER BY 1,2' \
    > "/tmp/balances-$db.txt"
done
diff /tmp/counts-bkdash_sales.txt /tmp/counts-bkdash_sales_restore_20261123120000.txt && echo counts match
diff /tmp/balances-bkdash_sales.txt /tmp/balances-bkdash_sales_restore_20261123120000.txt && echo balances match
```

Expect the same number of tables, the same counts and the same balances.

Clean up when done:

```bash
kubectl -n bkdash exec postgres-0 -- psql -U postgres -d postgres -c 'DROP DATABASE bkdash_sales_restore_20261123120000'
```

## Promote a restored copy (deliberate, not scripted)

Restoring over a live database is a rename, never a `pg_restore` into it:

1. Scale the owning service to zero (`kubectl -n bkdash scale deploy/sales --replicas=0`).
2. Restore into a fresh name (above).
3. Rename: `ALTER DATABASE bkdash_sales RENAME TO bkdash_sales_broken;`
   then `ALTER DATABASE bkdash_sales_restore_<ts> RENAME TO bkdash_sales;`.
4. Scale the service back and run its smoke checks.
5. Keep `bkdash_sales_broken` until the restore is confirmed; drop it after.

Steps 1–4 belong to a production stage with a maintenance window; here the drill
stops at "restored copy matches".

## Restore the RabbitMQ definitions

```bash
kubectl -n bkdash port-forward svc/rabbitmq 15672:15672 &
curl -u "$RABBITMQ_DEFAULT_USER:$RABBITMQ_DEFAULT_PASS" \
  -X POST -H 'content-type: application/json' \
  --data-binary @rabbitmq-definitions-2026-11-23.json \
  http://localhost:15672/api/definitions
```

The services also re-declare their own queues and bindings at boot
(`assertQueue`/`assertExchange`), so a missing definitions file costs the users,
vhosts and policies, not the topology the code owns.

## Restore item images from a snapshot

The image restore puts one daily snapshot back into the private
`bkdash-item-images` bucket:

```bash
scripts/ops/restore-minio.sh
# -> restoring newest item-image snapshot from minio-backup (pod minio-restore-...)
scripts/ops/restore-minio.sh --snapshot 2026-12-23
scripts/ops/restore-minio.sh --snapshot 2026-12-23 --keep
```

`--snapshot <YYYY-MM-DD>` picks a date directory; without it the newest
snapshot is used. `--keep` leaves the pod behind for inspection (then
`kubectl -n bkdash logs pod/<pod>`). The script starts a short-lived pod that
mounts both the `minio-backup` ConfigMap and PVC read-only, runs `restore.sh`
and waits for it to succeed.

Restore is deliberately exact: it mirrors the snapshot into the bucket with
`--overwrite --remove`, so objects uploaded after that snapshot are removed and
the bucket matches the chosen date. It creates the bucket if it is missing. If
the bucket already holds newer images you need, take a fresh snapshot first
(`kubectl -n bkdash create job --from=cronjob/minio-backup`) or restore to a
scratch bucket by editing the `MINIO_BUCKET` env in the pod; do not run it
casually on a live stage. The object keys are the same paths that
`items.image_key` stores, so a restored object is readable through the normal
signed-link path without touching the inventory database.

If no snapshot exists yet (no image has ever been uploaded, or the
`minio-backup` Job has not run), there is nothing to restore: the inventory
database's `items.image_key` values would point at missing objects, so either
clear those image references or re-upload the images through
`POST /v1/items/images` and attach them again.

## Redis

Intentionally not persisted: OTP handoffs, rate-limit windows and short-lived
caches. A restore never includes Redis, and losing it costs at most one new OTP
per user in flight. `appendonly` is on for the dev stack only so a restart does
not clear the counters mid-walk.

## Troubleshooting

- `no dump for <database> on /backups` — the volume is empty or the Job never
  ran: check `kubectl get pvc postgres-backup` and the Job log.
- `backup directory /backups is not mounted` — the Job's volume is missing; the
  script exits 1 rather than writing into the container filesystem.
- `FAILED <database>` — `pg_dump` could not read it; the other databases still
  dumped. Check `kubectl logs` and the credentials in `bkdash-db`.
- The restore pod stays `Pending` with `volume is already used by pod ...` — a
  dump Job is still running on the ReadWriteOnce claim. Wait for it.
- `pg_restore: error: unsupported version` — the dump came from a newer server
  than the client image. The image is pinned to the same major version as the
  StatefulSet (`postgres:18-alpine`).
- `bucket bkdash-item-images does not exist yet; nothing to back up` — no item
  image has been uploaded yet; this is not a failed backup.
- `no snapshots directory at /backups/minio` or `snapshot <date> has no
  bkdash-item-images directory` — the `minio-backup` claim is empty or that
  date's snapshot is missing; check `kubectl -n bkdash get pvc minio-backup` and
  the `minio-backup` Job logs.
- `Access Denied` or `InvalidAccessKeyId` from `mc` — the `bkdash-infra`
  Secret's `MINIO_ROOT_USER` / `MINIO_ROOT_PASSWORD` no longer match the
  running MinIO pod; rotate the Secret and restart MinIO before retrying.
