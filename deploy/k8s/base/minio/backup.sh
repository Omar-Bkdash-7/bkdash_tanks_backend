#!/bin/sh
# Item-image backup — runs inside the pinned MinIO image (which bundles `mc`)
# with the `minio-backup` PVC mounted at $BACKUP_DIR.
#
# One directory per UTC date: $BACKUP_DIR/minio/<YYYY-MM-DD>/<bucket>.
# `mc mirror` copies every object with its metadata; the copy is written under
# a `.partial` name and renamed only after mc exits 0, so an interrupted run
# never leaves a directory that looks like a complete daily snapshot.
#
# The newest $BACKUP_KEEP snapshots stay, by date directory name (default 7),
# matching the database and RabbitMQ backup windows. A snapshot is a full copy
# rather than a mirror of the current bucket: an accidental delete or
# overwrite in MinIO must not be propagated into the backup.
#
# A missing bucket means the app has not uploaded its first item image yet:
# that is logged and treated as nothing to back up, not a failed backup.
# `--prune-only` applies retention without talking to MinIO.
set -eu

BACKUP_DIR="${BACKUP_DIR:-/backups}"
BACKUP_KEEP="${BACKUP_KEEP:-7}"
MINIO_ENDPOINT="${MINIO_ENDPOINT:-http://minio:9000}"
MINIO_BUCKET="${MINIO_BUCKET:-bkdash-item-images}"
SNAPSHOT_DIR="$BACKUP_DIR/minio"
MC_CONFIG_DIR="${MC_CONFIG_DIR:-/tmp/mc}"
export MC_CONFIG_DIR

case "$BACKUP_KEEP" in
  ''|*[!0-9]*|0)
    echo "BACKUP_KEEP must be a positive integer" >&2
    exit 1
    ;;
esac

if [ ! -d "$BACKUP_DIR" ]; then
  echo "backup directory $BACKUP_DIR is not mounted" >&2
  exit 1
fi

mkdir -p "$SNAPSHOT_DIR" "$MC_CONFIG_DIR"

prune() {
  kept=0
  for dir in $(ls -1d "$SNAPSHOT_DIR"/[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] 2>/dev/null | sort -r || true); do
    kept=$((kept + 1))
    if [ "$kept" -gt "$BACKUP_KEEP" ]; then
      rm -rf "$dir"
      echo "pruned $(basename "$dir")"
    fi
  done
  rm -rf "$SNAPSHOT_DIR"/*.partial 2>/dev/null || true
}

if [ "${1:-}" = "--prune-only" ]; then
  prune
  exit 0
fi

: "${MINIO_ACCESS_KEY:?MINIO_ACCESS_KEY is required}"
: "${MINIO_SECRET_KEY:?MINIO_SECRET_KEY is required}"

# The alias config lives under /tmp because the container runs as an
# unprivileged user with no writable home directory.
mc alias set minio-backup "$MINIO_ENDPOINT" "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY" >/dev/null

stamp="$(date -u +%Y-%m-%d)"
target="$SNAPSHOT_DIR/$stamp"
partial="$target.partial"

# Before the first upload the app has never created the bucket. Nothing needs
# copying, and old snapshots (if any) still age out normally.
if ! mc stat "minio-backup/$MINIO_BUCKET" >/dev/null 2>&1; then
  echo "bucket $MINIO_BUCKET does not exist yet; nothing to back up"
  prune
  exit 0
fi

# Mirror into a fresh .partial directory, then swap it into place. A rerun on
# the same UTC day replaces the snapshot only after the new mirror succeeds.
rm -rf "$partial"
if ! mc mirror --overwrite "minio-backup/$MINIO_BUCKET" "$partial/$MINIO_BUCKET"; then
  rm -rf "$partial"
  echo "FAILED mirroring $MINIO_BUCKET" >&2
  exit 1
fi
rm -rf "$target"
mv "$partial" "$target"

prune

echo "backups in $SNAPSHOT_DIR:"
ls -1 "$SNAPSHOT_DIR" 2>/dev/null || true
