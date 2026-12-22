#!/usr/bin/env bash
#
# scripts/k8s-up.sh — bring the platform up on kind: the supporting
# infrastructure (M1.11), the three services on top of it (M1.12.1) and the
# Gateway API entry point served by Envoy Gateway (M1.12.2).
# `npm run k8s:up` is the documented entry point.
#
# What it does, in order:
#   1. generates deploy/k8s/overlays/dev/secrets.yaml from its example when
#      the file is missing or predates the applications' Secret (the generated
#      copy is gitignored),
#   2. creates the kind cluster from deploy/k8s/kind-config.yaml when it does
#      not exist yet — one node, host 8080 -> node 80, and the apiserver's
#      NodePort range widened to include 80 (kind-config.yaml),
#   3. installs metrics-server from its pinned official manifest when it is
#      missing (the Metrics API the M6.3 HPAs read) and grants it the
#      --kubelet-insecure-tls the kind kubelet needs,
#   4. installs Envoy Gateway with Helm per the official quickstart when it
#      is not installed yet (pinned EG_VERSION, its namespace), and waits
#      for its control plane to be Available — the CRDs the overlay needs
#      ship with the chart,
#   5. builds the service images that are missing or whose baked build-input
#      hash (Dockerfile, lockfile, prune scripts) is stale, and loads them all
#      — one per service plus the migrate image — into the node with `kind load
#      docker-image`; nothing is pulled from a registry;
#      K8S_REBUILD_IMAGES=1 forces a rebuild,
#   6. applies the dev overlay through scripts/k8s-apply.sh (M6.1): the
#      migration Jobs first, waited on, then the Deployments — so no service
#      ever boots against a schema that does not exist yet,
#   7. restarts the Deployments when this run rebuilt an image (their pod
#      template still names `:local`, which a rebuild alone does not change),
#   8. waits for every workload to report its rollout as complete — including
#      the managed Envoy deployment and the Gateway's Programmed condition —
#      so the command returning means "Ready", not "submitted",
#   9. prints the addresses a developer needs.
#
# Idempotent: a second run re-applies the overlay, re-runs the migrations
# and waits again; the Helm release is detected and skipped. Data lives in
# the cluster's claims; `npm run k8s:down` deletes the cluster, hence them.
set -euo pipefail

CLUSTER_NAME="${KIND_CLUSTER_NAME:-bkdash}"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
KIND_CONFIG="$ROOT_DIR/deploy/k8s/kind-config.yaml"
OVERLAY_DIR="$ROOT_DIR/deploy/k8s/overlays/dev"
NAMESPACE="bkdash"
EG_NAMESPACE="envoy-gateway-system"
# Envoy Gateway, pinned by tag — steering forbids `latest`. The current
# release at the time of M1.12.2; `helm upgrade` moves it deliberately.
EG_VERSION="${EG_VERSION:-v1.10.0}"
ROLLOUT_TIMEOUT="${K8S_ROLLOUT_TIMEOUT:-600s}"
REBUILD_IMAGES="${K8S_REBUILD_IMAGES:-0}"
# Every service that ships an image, in the order they are built and waited
# on. M3 added production, M4 added sales and M5.10 added finance (hr arrived
# with M5.1): a service missing here is never built, never loaded and never
# waited on, so the cluster keeps whatever stale tag the node held — the exact
# failure that made `/v1/boms` answer 404 while the Deployment looked Ready.
SERVICES=(auth notification gateway inventory procurement production sales hr finance)
require() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "k8s:up: '$1' is required but not on PATH" >&2
    exit 1
  }
}

require kind
require kubectl
require docker
require helm
require node

# The images bake a hash of the shared build inputs into the
# `org.bkdash.build-inputs` label (Dockerfile, migrate/runtime stages). An
# image is rebuilt when it is missing, when the label does not match the
# current hash, or when K8S_REBUILD_IMAGES=1. Comparing content avoids the
# timestamp trap: Docker reuses the same image ID when a rebuild produces
# identical content, so an image can look older than the Dockerfile forever.
# Application source changes still need an explicit rebuild; the expensive,
# size-defining inputs are the ones tracked here.
BUILD_INPUT_FILES=(
  "$ROOT_DIR/Dockerfile"
  "$ROOT_DIR/package.json"
  "$ROOT_DIR/package-lock.json"
  "$ROOT_DIR/scripts/prune-node-modules.mjs"
  "$ROOT_DIR/scripts/prune-migrate-node-modules.mjs"
)
BUILD_INPUTS_HASH="$(
  node -e '
    const fs = require("node:fs");
    const crypto = require("node:crypto");
    const hash = crypto.createHash("sha256");
    for (const file of process.argv.slice(1)) {
      hash.update(file);
      hash.update(fs.readFileSync(file));
    }
    process.stdout.write(hash.digest("hex"));
  ' "${BUILD_INPUT_FILES[@]}"
)"

image_needs_build() {
  local image="$1"
  [ "$REBUILD_IMAGES" = "1" ] && return 0
  docker image inspect "$image" >/dev/null 2>&1 || return 0

  local baked
  baked="$(docker image inspect \
    -f '{{ index .Config.Labels "org.bkdash.build-inputs" }}' \
    "$image" 2>/dev/null)" || return 0
  [ "$baked" = "$BUILD_INPUTS_HASH" ] && return 1
  return 0
}

# --- 1. the development secrets -------------------------------------------
if [ ! -f "$OVERLAY_DIR/secrets.yaml" ]; then
  echo "== generating $OVERLAY_DIR/secrets.yaml from its example"
  cp "$OVERLAY_DIR/secrets.example.yaml" "$OVERLAY_DIR/secrets.yaml"
elif ! grep -q 'name: bkdash-auth' "$OVERLAY_DIR/secrets.yaml"; then
  # M1.11 shipped two Secrets; M1.12.1 adds the applications' one. A copy
  # generated before that would boot auth without a signing key.
  echo "== $OVERLAY_DIR/secrets.yaml predates the applications layer (no bkdash-auth Secret)"
  echo "   regenerating it from the example"
  cp "$OVERLAY_DIR/secrets.example.yaml" "$OVERLAY_DIR/secrets.yaml"
elif ! grep -q 'BOOTSTRAP_ADMIN_EMAIL' "$OVERLAY_DIR/secrets.yaml"; then
  # M2.12 seeds the first ADMIN from this Secret; a copy generated by M1.12
  # has no key, and the migration Job would fail on a missing reference.
  echo "== $OVERLAY_DIR/secrets.yaml predates the milestone layer (no BOOTSTRAP_ADMIN_*)"
  echo "   regenerating it from the example"
  cp "$OVERLAY_DIR/secrets.example.yaml" "$OVERLAY_DIR/secrets.yaml"
elif ! grep -q 'MINIO_ROOT_USER' "$OVERLAY_DIR/secrets.yaml"; then
  # Item images read the object-store credentials from bkdash-infra; an older
  # copy would fail the MinIO pod and the inventory Deployment on boot.
  echo "== $OVERLAY_DIR/secrets.yaml predates item images (no MINIO_ROOT_*)"
  echo "   regenerating it from the example"
  cp "$OVERLAY_DIR/secrets.example.yaml" "$OVERLAY_DIR/secrets.yaml"
elif grep -q 'name: sales-db' "$OVERLAY_DIR/secrets.yaml"; then
  # M4.12 composes the sales DATABASE_URL from bkdash-db's SALES_DB_* triple,
  # so the example no longer carries a `sales-db` Secret. A copy that still
  # HAS one is older than that change: it spells the sales password a second
  # time, and re-running with it leaves the drift in place — an unused secret
  # nobody rotates, next to the one the Deployment reads.
  #
  # The test is for PRESENCE, unlike the two above, because absence is now the
  # correct state: a "no sales-db" test would regenerate this file on every
  # run forever, discarding whatever the developer put in it.
  echo "== $OVERLAY_DIR/secrets.yaml predates M4.12 (still carries the sales-db Secret)"
  echo "   regenerating it from the example"
  cp "$OVERLAY_DIR/secrets.example.yaml" "$OVERLAY_DIR/secrets.yaml"
fi

# Keep the secrets owner-only on every run, including copies created before
# this rule. The generated development secrets file carries credentials; the
# root .env and the Firebase service-account keys are placed by hand, so
# tighten them here too when they exist.
chmod 600 "$OVERLAY_DIR/secrets.yaml"
if [ -f "$ROOT_DIR/.env" ]; then
  chmod 600 "$ROOT_DIR/.env"
fi
for key_file in "$ROOT_DIR"/secrets/*.json; do
  if [ -f "$key_file" ]; then
    chmod 600 "$key_file"
  fi
done

# --- 2. the cluster --------------------------------------------------------
if kind get clusters 2>/dev/null | grep -qx "$CLUSTER_NAME"; then
  echo "== kind cluster '$CLUSTER_NAME' already exists"
else
  # The node publishes host 8080 -> node 80, and the compose `apps` profile
  # publishes 8080 for the gateway. Only one of them can hold the port, so
  # say which container is in the way instead of letting docker report
  # "port is already allocated" from inside kind.
  holders="$(docker ps --filter "publish=8080" --format '{{.Names}}' | grep -v "^${CLUSTER_NAME}-control-plane$" | paste -sd, - || true)"
  if [ -n "$holders" ]; then
    cat >&2 <<EOF
k8s:up: host port 8080 is already published by: $holders

Both the compose applications (M1.10) and this kind node want it. Stop the
compose gateway first, for example:

  docker stop bkdash-gateway        # keep the rest of the compose stack
  docker compose --profile apps down  # or stop the whole apps profile

EOF
    exit 1
  fi
  echo "== creating the kind cluster '$CLUSTER_NAME'"
  kind create cluster --name "$CLUSTER_NAME" --config "$KIND_CONFIG" --wait 120s
fi

# --- 3. metrics-server — the Metrics API the HPAs read (M6.3) --------------
# A CPU HPA does nothing without the Metrics API. The official components
# manifest is pinned; kind's kubelet serves a self-signed certificate without
# the node IP in its SANs, so the server needs --kubelet-insecure-tls. The
# argument is added once: appending it on every `up` would duplicate it.
METRICS_SERVER_VERSION="${METRICS_SERVER_VERSION:-v0.9.1}"
if kubectl -n kube-system get deployment metrics-server >/dev/null 2>&1; then
  echo "== metrics-server is installed ($METRICS_SERVER_VERSION)"
else
  echo "== installing metrics-server $METRICS_SERVER_VERSION"
  kubectl apply -f "https://github.com/kubernetes-sigs/metrics-server/releases/download/$METRICS_SERVER_VERSION/components.yaml"
fi
if ! kubectl -n kube-system get deployment metrics-server \
  -o jsonpath='{.spec.template.spec.containers[0].args}' |
  grep -q -- '--kubelet-insecure-tls'; then
  kubectl -n kube-system patch deployment metrics-server --type=json \
    -p='[{"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"--kubelet-insecure-tls"}]'
fi
kubectl -n kube-system rollout status deployment/metrics-server --timeout=180s

# --- 4. Envoy Gateway — the Gateway API controller (M1.12.2) ---------------
# The official quickstart, verbatim shape: install the chart (it carries the
# Gateway API and Envoy Gateway CRDs), wait for the control plane to become
# Available. Detected by the release's status, so a second `up` skips it;
# a different EG_VERSION is moved with `helm upgrade` on purpose.
if helm status eg -n "$EG_NAMESPACE" >/dev/null 2>&1; then
  echo "== Envoy Gateway is installed (helm release 'eg', $EG_VERSION)"
else
  echo "== installing Envoy Gateway $EG_VERSION with Helm (official quickstart)"
  helm install eg oci://docker.io/envoyproxy/gateway-helm \
    --version "$EG_VERSION" -n "$EG_NAMESPACE" --create-namespace
  kubectl wait --timeout=5m -n "$EG_NAMESPACE" \
    deployment/envoy-gateway --for=condition=Available
fi

# --- 4b. cert-manager — the TLS certificates (M6.7) -----------------------
# The Gateway's HTTPS listener reads a Secret that cert-manager issues from a
# self-signed Issuer (base/gateway-api/tls.yaml). Its control plane is cluster
# infrastructure like Envoy Gateway, so it is installed here from the pinned
# official manifest rather than from the manifest tree. The webhook has to be
# serving before a Certificate can be created, hence the rollout waits.
CERT_MANAGER_VERSION="${CERT_MANAGER_VERSION:-v1.21.3}"
if kubectl -n cert-manager get deployment cert-manager >/dev/null 2>&1; then
  echo "== cert-manager is installed ($CERT_MANAGER_VERSION)"
else
  echo "== installing cert-manager $CERT_MANAGER_VERSION (official manifest)"
  kubectl apply -f "https://github.com/cert-manager/cert-manager/releases/download/$CERT_MANAGER_VERSION/cert-manager.yaml"
fi
kubectl -n cert-manager rollout status deployment/cert-manager --timeout=300s
kubectl -n cert-manager rollout status deployment/cert-manager-webhook --timeout=300s

# --- 5. the images ---------------------------------------------------------
# Built and loaded BEFORE any manifest is applied: the Deployments name
# `:local`, and a pod created before `kind load` would sit in ImagePullBackOff
# until its backoff timer expired, even once the image had arrived.
rebuilt_images=0
for service in "${SERVICES[@]}"; do
  if image_needs_build "bkdash/$service:local"; then
    echo "== building bkdash/$service:local"
    docker build --target runtime --build-arg SERVICE="$service" \
      --build-arg BUILD_INPUTS="$BUILD_INPUTS_HASH" \
      -t "bkdash/$service:local" "$ROOT_DIR"
    rebuilt_images=1
  fi
done
if image_needs_build bkdash/migrate:local; then
  echo "== building bkdash/migrate:local"
  docker build --target migrate \
    --build-arg BUILD_INPUTS="$BUILD_INPUTS_HASH" \
    -t bkdash/migrate:local "$ROOT_DIR"
  rebuilt_images=1
fi

load_images=()
for service in "${SERVICES[@]}"; do
  load_images+=("bkdash/$service:local")
done
load_images+=("bkdash/migrate:local")
echo "== loading the images into the kind node"
kind load docker-image --name "$CLUSTER_NAME" "${load_images[@]}"

# --- 6. the environment, schema before anything serves ---------------------
# One overlay per stage (M6.1). scripts/k8s-apply.sh renders
# deploy/k8s/overlays/dev once, applies its migration Jobs, waits for them to
# complete, and only then applies the Deployments — kustomize itself has no
# ordering, so this script is where the order lives.
apps_were_running=0
if kubectl -n "$NAMESPACE" get deployment/auth >/dev/null 2>&1; then
  apps_were_running=1
fi

bash "$ROOT_DIR/scripts/k8s-apply.sh" dev

# --- 7. the rebuilt images -------------------------------------------------
# A Deployment's pod template still names `:local`; rebuilding the tag does not
# change the template, so a running pod would keep the old image. Restart the
# deployments when this run rebuilt at least one image to make the rollout
# resolve the freshly loaded tag.
if [ "$rebuilt_images" = "1" ] && [ "$apps_were_running" = "1" ]; then
  echo "== restarting the application deployments to use the rebuilt images"
  restart_targets=()
  for service in "${SERVICES[@]}"; do
    restart_targets+=("deployment/$service")
  done
  kubectl -n "$NAMESPACE" rollout restart "${restart_targets[@]}"
fi

# --- 8. the workloads ------------------------------------------------------
echo "== waiting for the workloads (timeout $ROLLOUT_TIMEOUT)"
for workload in statefulset/postgres statefulset/redis statefulset/rabbitmq statefulset/minio; do
  kubectl -n "$NAMESPACE" rollout status "$workload" --timeout "$ROLLOUT_TIMEOUT"
done
kubectl -n "$NAMESPACE" rollout status deployment/mailpit --timeout "$ROLLOUT_TIMEOUT"
for service in "${SERVICES[@]}"; do
  kubectl -n "$NAMESPACE" rollout status "deployment/$service" --timeout "$ROLLOUT_TIMEOUT"
done

# --- 9. the Gateway API data plane -----------------------------------------
# Envoy Gateway provisions the managed Envoy deployment for the Gateway once
# the route is attached; wait for its rollout and for the Gateway's own
# Programmed condition, wherever in the cluster the infrastructure landed.
ENVOY_DEPLOYMENT="$(kubectl get deploy -A \
  --selector=gateway.envoyproxy.io/owning-gateway-name=bkdash \
  -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)"
if [ -n "$ENVOY_DEPLOYMENT" ]; then
  ENVOY_NS="$(kubectl get deploy -A \
    --selector=gateway.envoyproxy.io/owning-gateway-name=bkdash \
    -o jsonpath='{.items[0].metadata.namespace}')"
  kubectl -n "$ENVOY_NS" rollout status "deployment/$ENVOY_DEPLOYMENT" --timeout "$ROLLOUT_TIMEOUT"
fi
# The certificate comes from cert-manager after the overlay is applied; the
# Gateway's TLS listener is only valid once the Secret exists, so both waits
# are needed (the second one after the first can now pass).
kubectl -n "$NAMESPACE" wait --for=condition=Ready certificate/bkdash-tls --timeout "$ROLLOUT_TIMEOUT"
kubectl -n "$NAMESPACE" wait --for=condition=programmed gateway/bkdash --timeout "$ROLLOUT_TIMEOUT"

echo
kubectl -n "$NAMESPACE" get pods
echo
cat <<'EOF'
The platform is Ready: the infrastructure, the eight migration Jobs (auth also
seeds the bootstrap ADMIN, sales the price lists and the WALKIN customer,
finance the expense categories and the default cashboxes), the nine services
(the gateway twice) and the Gateway API entry point. The gateway is published
by the kind node itself:

  http://localhost:8080            # the Gateway -> Envoy -> gateway service
  scripts/smoke-m1.sh              # the M1 walk against the same address
  scripts/smoke-m2.sh              # the M2 walk: login, stock, invoice, restart
  scripts/smoke-m5.sh              # the M5 walk: M4 plus wages, expense, exchange and reports

The UIs are not published by the cluster -- reach them with a port-forward:

  kubectl -n bkdash port-forward svc/rabbitmq 15673:15672 # http://localhost:15673 (admin)
  kubectl -n bkdash port-forward svc/mailpit 8025:8025    # the Mailpit UI; the walks open their own

15673 rather than 15672 avoids the compose broker. PostgreSQL and Redis are
in-cluster only; `kubectl -n bkdash exec` reaches them.
EOF
