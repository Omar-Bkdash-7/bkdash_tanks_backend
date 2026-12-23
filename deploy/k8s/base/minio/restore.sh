#!/bin/sh
# Item-image restore — mirrors one daily snapshot from the `minio-backup` PVC
# back into the private bucket. Started by scripts/ops/restore-minio.sh in a
# short-lived pod that mounts the same image, ConfigMap and PVC as the backup
# CronJob.
#
# SNAPSHOT is a date directory under $BACKUP_DIR/minio; empty means the newest
# one. The final `mc mirror --overwrite --remove` makes the bucket match the
# snapshot exactly, so objects uploaded after that snapshot are removed. That
# is deliberate: a restore returns item images to a known point in time.
set -eu

BACKUP_DIR="${BACKUP_DIR:-/backups}"
MINIO_BUCKET="${MINIO_BUCKET:-bkdash-item-images}"
MINIO_ENDPOINT="${MINIO_ENDPOINT:-http://minio:9000}"
SNAPSHOT="${SNAPSHOT:-}"
MC_CONFIG_DIR="${MC_CONFIG_DIR:-/tmp/mc}"
export MC_CONFIG_DIR

: "${MINIO_ACCESS_KEY:?MINIO_ACCESS_KEY is required}"
: "${MINIO_SECRET_KEY:?MINIO_SECRET_KEY is required}"
mkdir -p "$MC_CONFIG_DIR"

if [ ! -d "$BACKUP_DIR/minio" ]; then
  echo "no snapshots directory at $BACKUP_DIR/minio" >&2
  exit 1
fi

if [ -z "$SNAPSHOT" ]; then
  for dir in $(ls -1 "$BACKUP_DIR/minio" 2>/dev/null | sort || true); do
    case "$dir" in
      [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]) SNAPSHOT="$dir" ;;
    esac
  done
fi

case "$SNAPSHOT" in
  [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]) ;;
  *)
    echo "no snapshot found (expected $BACKUP_DIR/minio/<YYYY-MM-DD>)" >&2
    exit 1
    ;;
esac

source_dir="$BACKUP_DIR/minio/$SNAPSHOT/$MINIO_BUCKET"
if [ ! -d "$source_dir" ]; then
  echo "snapshot $SNAPSHOT has no $MINIO_BUCKET directory" >&2
  exit 1
fi

mc alias set minio-backup "$MINIO_ENDPOINT" "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY" >/dev/null
mc mb --ignore-existing "minio-backup/$MINIO_BUCKET" >/dev/null
mc mirror --overwrite --remove "$source_dir" "minio-backup/$MINIO_BUCKET"
echo "restored $MINIO_BUCKET from snapshot $SNAPSHOT"
