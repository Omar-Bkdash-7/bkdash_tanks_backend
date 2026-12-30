#!/usr/bin/env bash
#
# scripts/smoke-m2.sh — the M2.12 acceptance walk (docs/tasks/m2.md):
#
#   login (bootstrap ADMIN) → create an item and a supplier → draft a purchase
#   invoice → confirm it → RESTART THE INVENTORY POD while the event is in
#   flight → the balance moves EXACTLY once (one purchase movement, onHand 10,
#   not 20) and the invoice reaches APPLIED.
#
# Everything is HTTP against the platform of `npm run k8s:up` on kind: the
# gateway answers on http://localhost:8080 (the kind node publishes it), and
# the login code is read from Mailpit, which the wrapper reaches over a
# port-forward:
#
#   npm run k8s:up
#   bash scripts/mailpit-forward.sh scripts/smoke-m2.sh
#
# The restart is the point of the walk. inventory consumes
# procurement.purchase-invoice.confirmed.v1 off RabbitMQ; killing the pod
# mid-flight is only safe if the broker redelivers an unacknowledged message
# AND the consumer deduplicates it against the invoice — a lost event leaves onHand at 0, a
# doubled one leaves it at 20. Both are failures here.
#
# The token comes from the service's own OTP flow, as the real client would:
# the ADMIN is seeded by the migrate-auth Job (M2.12) and carries every
# permission, which is what makes the seeded account the smoke's identity.
# Running twice within AUTH_OTP_RESEND_INTERVAL_SECONDS (60s) hits the auth
# damper; the script waits it out instead of failing.
#
# No jq is assumed. Every step asserts, and the script exits non-zero on the
# first surprise, so `&&` chains and CI steps stay honest.
set -euo pipefail

GATEWAY_URL="${GATEWAY_URL:-http://localhost:8080}"
MAILPIT_URL="${MAILPIT_URL:-http://localhost:8025}"
NAMESPACE="${BKDASH_NAMESPACE:-bkdash}"
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@bkdash.local}"
READY_TIMEOUT_SECONDS="${READY_TIMEOUT_SECONDS:-180}"
MAIL_TIMEOUT_SECONDS="${MAIL_TIMEOUT_SECONDS:-90}"
APPLY_TIMEOUT_SECONDS="${APPLY_TIMEOUT_SECONDS:-180}"

BODY_FILE="$(mktemp)"
trap 'rm -f "$BODY_FILE"' EXIT

STATUS=""
BODY=""
TOKEN=""

say() { printf '\n== %s\n' "$1"; }
die() {
  printf '\nFAIL — %s\n' "$1" >&2
  exit 1
}

json_string() {
  printf '%s' "$1" |
    grep -o "\"$2\":\"[^\"]*\"" | head -1 | cut -d'"' -f4 || true
}

json_number() {
  printf '%s' "$1" |
    grep -o "\"$2\":[0-9]*" | head -1 | cut -d: -f2 || true
}

request() {
  local method=$1 path=$2 data=${3:-}
  local args=(-sS -o "$BODY_FILE" -w '%{http_code}' -X "$method")
  if [ -n "$TOKEN" ]; then args+=(-H "Authorization: Bearer $TOKEN"); fi
  if [ -n "$data" ]; then
    args+=(-H 'content-type: application/json' --data "$data")
  fi
  STATUS="$(curl "${args[@]}" "$GATEWAY_URL$path")"
  BODY="$(cat "$BODY_FILE")"
}

expect_status() {
  if [ "$STATUS" != "$1" ]; then die "$2: expected HTTP $1, got $STATUS — $BODY"; fi
}

deadline_in() { echo $(($(date +%s) + $1)); }
expired() { [ "$(date +%s)" -ge "$1" ]; }

say "1/10 wait for the gateway (/health/ready)"
deadline=$(deadline_in "$READY_TIMEOUT_SECONDS")
until curl -fsS "$GATEWAY_URL/health/ready" >/dev/null 2>&1; do
  if expired "$deadline"; then
    die "the gateway did not become ready within ${READY_TIMEOUT_SECONDS}s"
  fi
  sleep 2
done
echo "   ready"

# The newest message already in Mailpit: the code is read only after a NEW one
# arrives, so a re-run cannot pick the previous run's (already used) code.
newest_message_id() {
  curl -sS "$MAILPIT_URL/api/v1/search?query=to%3A${ADMIN_EMAIL}" |
    grep -o '"ID":"[^"]*"' | head -1 | cut -d'"' -f4 || true
}

say "2/10 request the login code for $ADMIN_EMAIL"
# The resend damper answers 202 even when it sends nothing (a code was issued
# moments ago), so a request is not proof of a mail: the walk asks, waits for a
# NEW message, and asks again until the damper clears - within one deadline.
MAIL_BEFORE="$(newest_message_id)"
# A damped request costs a whole resend interval (AUTH_OTP_RESEND_INTERVAL_SECONDS),
# so the retries are spaced by more than that rather than hammering the damper.
RESEND_WAIT_SECONDS="${RESEND_WAIT_SECONDS:-61}"
MAIL_DEADLINE_SECONDS=$((MAIL_TIMEOUT_SECONDS + 3 * RESEND_WAIT_SECONDS))
deadline=$(deadline_in "$MAIL_DEADLINE_SECONDS")
MESSAGE_ID=""
while :; do
  request POST /v1/auth/otp/request "{\"email\":\"$ADMIN_EMAIL\"}"
  case "$STATUS" in
    202 | 429) ;;
    *) die "otp request answered $STATUS - $BODY" ;;
  esac
  wait_until=$(deadline_in 25)
  while :; do
    CANDIDATE="$(newest_message_id)"
    if [ -n "$CANDIDATE" ] && [ "$CANDIDATE" != "$MAIL_BEFORE" ]; then
      MESSAGE_ID="$CANDIDATE"
      break 2
    fi
    if expired "$wait_until"; then break; fi
    sleep 2
  done
  if expired "$deadline"; then
    die "no new email for $ADMIN_EMAIL after ${MAIL_DEADLINE_SECONDS}s (is Mailpit port-forwarded?)"
  fi
  echo "   no code yet (the resend damper); waiting ${RESEND_WAIT_SECONDS}s and asking again"
  sleep "$RESEND_WAIT_SECONDS"
done

say "3/10 read the code from the message this run asked for"
# The code lives in the plain-text part; the envelope around it carries a base64
# message id and a timestamp, either of which can hold a six-digit run.
MESSAGE="$(curl -sS "$MAILPIT_URL/api/v1/message/$MESSAGE_ID")"
CODE="$(
  printf '%s' "$MESSAGE" |
    grep -o '"Text":"[^"]*"' | head -1 |
    grep -oE '[0-9]{6}' | head -1 || true
)"
if [ -z "$CODE" ]; then die "the Mailpit message carried no login code in its text part"; fi
echo "   code read (${#CODE} digits)"

say "4/10 verify the code and hold the ADMIN token"
request POST /v1/auth/otp/verify "{\"email\":\"$ADMIN_EMAIL\",\"code\":\"$CODE\"}"
expect_status 200 "otp verify"
TOKEN="$(json_string "$BODY" accessToken)"
if [ -z "$TOKEN" ]; then die "verify answered no access token — $BODY"; fi
request GET /v1/auth/me
expect_status 200 "/me"
if [ "$(json_string "$BODY" role)" != "ADMIN" ]; then
  die "the bootstrap account is not ADMIN — $BODY"
fi
echo "   signed in as ADMIN (the seeded account carries every permission)"

# A unique suffix per run: the smoke must be re-runnable against one cluster.
STAMP="$(date +%s)"
SKU="SMOKE-${STAMP}"
SUPPLIER_CODE="SMOKE-SUP-${STAMP}"

say "5/10 create the item $SKU"
request POST /v1/items \
  "{\"sku\":\"$SKU\",\"type\":\"RAW_MATERIAL\",\"name\":\"Smoke raw material\",\"unitCode\":\"PCS\",\"minStockLevel\":\"0\",\"imageKey\":\"items/smoke-$SKU.png\"}"
expect_status 201 "create item"
ITEM_ID="$(json_string "$BODY" itemId)"
if [ -z "$ITEM_ID" ]; then die "create item answered no itemId — $BODY"; fi
echo "   itemId=$ITEM_ID"

say "6/10 create the supplier $SUPPLIER_CODE"
request POST /v1/suppliers \
  "{\"code\":\"$SUPPLIER_CODE\",\"name\":\"Smoke supplier\",\"paymentTermsDays\":30}"
expect_status 201 "create supplier"
SUPPLIER_ID="$(json_string "$BODY" supplierId)"
if [ -z "$SUPPLIER_ID" ]; then die "create supplier answered no supplierId — $BODY"; fi
echo "   supplierId=$SUPPLIER_ID"

say "7/10 draft and confirm a purchase invoice (10 PCS @ 100 USD, fx 15000)"
request POST /v1/purchase-invoices \
  "{\"supplierId\":\"$SUPPLIER_ID\",\"supplierInvoiceNo\":\"SMOKE-INV-${STAMP}\",\"invoiceDate\":\"2026-04-01\",\"dueDate\":\"2026-05-01\",\"currency\":\"USD\",\"fxRate\":\"15000\",\"lines\":[{\"itemId\":\"$ITEM_ID\",\"quantity\":\"10\",\"unitPrice\":\"100\"}]}"
expect_status 201 "create purchase invoice"
INVOICE_ID="$(json_string "$BODY" invoiceId)"
if [ -z "$INVOICE_ID" ]; then die "create invoice answered no invoiceId — $BODY"; fi
if [ "$(json_string "$BODY" totalBase)" != "15000000" ]; then
  die "the invoice's totalBase is not 15,000,000 — $BODY"
fi

request POST "/v1/purchase-invoices/$INVOICE_ID/confirm" "{}"
expect_status 200 "confirm purchase invoice"
if [ "$(json_string "$BODY" status)" != "CONFIRMED" ]; then
  die "the invoice did not confirm — $BODY"
fi
if [ "$(json_string "$BODY" inventoryStatus)" != "PENDING" ]; then
  die "the confirmed invoice did not leave inventory PENDING — $BODY"
fi
echo "   invoiceId=$INVOICE_ID confirmed; the stock event is in flight"

say "8/10 restart the inventory pod while the event is being processed"
command -v kubectl >/dev/null 2>&1 ||
  die "kubectl is required: this walk restarts the inventory pod"
kubectl -n "$NAMESPACE" delete pod -l app.kubernetes.io/name=inventory --wait=false >/dev/null
kubectl -n "$NAMESPACE" rollout status deployment/inventory --timeout=180s
echo "   inventory is back; the broker must redeliver what it did not acknowledge"

say "9/10 the balance moved EXACTLY once"
deadline=$(deadline_in "$APPLY_TIMEOUT_SECONDS")
ON_HAND=""
while :; do
  request GET "/v1/stock/balances?search=$SKU&limit=1"
  expect_status 200 "read balance"
  ON_HAND="$(json_string "$BODY" onHand)"
  if [ "$ON_HAND" = "10" ]; then break; fi
  if expired "$deadline"; then
    die "onHand stayed '${ON_HAND:-absent}' after ${APPLY_TIMEOUT_SECONDS}s (a lost event?)"
  fi
  sleep 2
done
if [ "$(json_string "$BODY" avgCostBase)" != "1500000" ]; then
  die "the average cost is not 1,500,000 — $BODY"
fi
if [ "$(json_string "$BODY" valueBase)" != "15000000" ]; then
  die "the stock value is not 15,000,000 — $BODY"
fi

request GET "/v1/stock/ledger?itemId=$ITEM_ID&limit=10"
expect_status 200 "read ledger"
TOTAL_MOVEMENTS="$(json_number "$BODY" total)"
if [ "$TOTAL_MOVEMENTS" != "1" ]; then
  die "the restart produced $TOTAL_MOVEMENTS movements for one invoice (a duplicate?) — $BODY"
fi
if [ "$(json_string "$BODY" quantity)" != "10" ]; then
  die "the movement is not 10 units — $BODY"
fi
echo "   onHand=10, avgCostBase=1,500,000, exactly one movement"

say "10/10 the invoice reports the event as applied"
deadline=$(deadline_in "$APPLY_TIMEOUT_SECONDS")
while :; do
  request GET "/v1/purchase-invoices/$INVOICE_ID"
  expect_status 200 "read purchase invoice"
  INVENTORY_STATUS="$(json_string "$BODY" inventoryStatus)"
  if [ "$INVENTORY_STATUS" = "APPLIED" ]; then break; fi
  if [ "$INVENTORY_STATUS" = "FAILED" ]; then
    die "the invoice's stock event FAILED — $BODY"
  fi
  if expired "$deadline"; then
    die "the invoice stayed ${INVENTORY_STATUS:-unknown} after ${APPLY_TIMEOUT_SECONDS}s"
  fi
  sleep 2
done
echo "   inventoryStatus=APPLIED"

printf '\nPASS — M2.12 smoke: login → item → supplier → invoice → confirm →\n'
printf '       inventory restart → balance moved once (onHand 10, one movement) → APPLIED\n'
