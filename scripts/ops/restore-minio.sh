#!/usr/bin/env bash
# scripts/ops/restore-minio.sh — restore one item-image snapshot from the
# minio-backup PVC into the private MinIO bucket, from the host.
#
# The snapshot lives on the `minio-backup` PVC, so the restore runs in the
# cluster: this script starts one short-lived pod that mounts the volume
# read-only and runs `restore.sh` from the minio-backup ConfigMap, waits for
# it, prints its log and removes it — unless --keep is given. The bucket ends
# up matching the chosen snapshot exactly, including deleting objects uploaded
# after that date; run it deliberately.
#
#   scripts/ops/restore-minio.sh
#   scripts/ops/restore-minio.sh --snapshot 2026-12-23
#   scripts/ops/restore-minio.sh --snapshot 2026-12-23 --keep
#
# Exit: 0 restored, 1 the pod failed, 64 bad usage.
set -euo pipefail

namespace="${BACKUP_NAMESPACE:-bkdash}"
image="${MINIO_IMAGE:-docker.io/coollabsio/minio:RELEASE.2025-04-22T22-12-26Z}"
snapshot=""
keep=0

usage() {
  sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --snapshot)
      [ "$#" -ge 2 ] || { echo "--snapshot needs a YYYY-MM-DD date" >&2; exit 64; }
      snapshot="$2"
      shift 2
      ;;
    --keep)
      keep=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "unknown argument: $1" >&2
      usage >&2
      exit 64
      ;;
  esac
done

if [ -n "$snapshot" ]; then
  case "$snapshot" in
    [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]) ;;
    *)
      echo "snapshot must be YYYY-MM-DD: $snapshot" >&2
      exit 64
      ;;
  esac
fi

suffix="$(date -u +%s)"
pod="minio-restore-$suffix"
echo "restoring ${snapshot:-newest} item-image snapshot from minio-backup (pod $pod)"

kubectl -n "$namespace" apply -f - <<YAML
apiVersion: v1
kind: Pod
metadata:
  name: $pod
  labels:
    app.kubernetes.io/name: minio-backup
    app.kubernetes.io/component: restore
    app.kubernetes.io/part-of: bkdash
spec:
  restartPolicy: Never
  securityContext:
    runAsNonRoot: true
    runAsUser: 1000
    runAsGroup: 1000
    fsGroup: 1000
    seccompProfile:
      type: RuntimeDefault
  containers:
    - name: restore
      image: $image
      imagePullPolicy: IfNotPresent
      command:
        - /bin/sh
        - /scripts/restore.sh
      env:
        - name: MINIO_ENDPOINT
          value: "http://minio:9000"
        - name: MINIO_ACCESS_KEY
          valueFrom:
            secretKeyRef:
              name: bkdash-infra
              key: MINIO_ROOT_USER
        - name: MINIO_SECRET_KEY
          valueFrom:
            secretKeyRef:
              name: bkdash-infra
              key: MINIO_ROOT_PASSWORD
        - name: MINIO_BUCKET
          value: "bkdash-item-images"
        - name: BACKUP_DIR
          value: "/backups"
        - name: SNAPSHOT
          value: "$snapshot"
      volumeMounts:
        - name: scripts
          mountPath: /scripts
          readOnly: true
        - name: backups
          mountPath: /backups
          readOnly: true
      resources:
        requests: { cpu: 25m, memory: 64Mi }
        limits: { memory: 256Mi }
      securityContext:
        allowPrivilegeEscalation: false
        capabilities:
          drop: ["ALL"]
  volumes:
    - name: scripts
      configMap:
        name: minio-backup
        defaultMode: 0555
    - name: backups
      persistentVolumeClaim:
        claimName: minio-backup
        readOnly: true
YAML

status=0
if ! kubectl -n "$namespace" wait --for=jsonpath='{.status.phase}'=Succeeded "pod/$pod" --timeout=900s; then
  status=1
fi
kubectl -n "$namespace" logs "pod/$pod" || true

if [ "$keep" -eq 0 ]; then
  kubectl -n "$namespace" delete pod "$pod" --wait=false >/dev/null || true
else
  echo "kept pod/$pod (restored snapshot: ${snapshot:-newest})"
fi

if [ "$status" -ne 0 ]; then
  echo "restore failed; the pod log is above" >&2
  exit 1
fi
