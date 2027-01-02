#!/usr/bin/env bash
#
# scripts/smoke-m3.sh — the M3.7 acceptance walk (docs/tasks/m3.md):
#
#   login (bootstrap ADMIN) → create a material and a product → create a
#   supplier and buy the material → define and activate a recipe → plan a run,
#   correct its consumption (so the waste report has a difference) → complete
#   it → the finished-product balance rises, at a unit cost equal to the
#   material cost divided by the good quantity → the waste report shows the
#   entered difference.
#
# Everything is HTTP against the platform of `npm run k8s:up` on kind; the
# login code is read from Mailpit, which the wrapper reaches over a
# port-forward:
#
#   npm run k8s:up
#   bash scripts/mailpit-forward.sh scripts/smoke-m3.sh
#
# The arithmetic the walk pins: 95 KG consumed at 10 = 950 for 8 good units →
# 118.75 per unit, and a plan of 90 against an actual of 95 → 5 of waste.
#
# No jq is assumed; the script exits non-zero on the first surprise.
set -euo pipefail

GATEWAY_URL="${GATEWAY_URL:-http://localhost:8080}"
MAILPIT_URL="${MAILPIT_URL:-http://localhost:8025}"
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@bkdash.local}"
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

# The newest message already in Mailpit: the code is read only after a NEW one
# arrives, so a re-run cannot pick the previous run's (already used) code.
newest_message_id() {
  curl -sS "$MAILPIT_URL/api/v1/search?query=to%3A${ADMIN_EMAIL}" |
    grep -o '"ID":"[^"]*"' | head -1 | cut -d'"' -f4 || true
}

say "1/9 request the login code for $ADMIN_EMAIL"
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

say "2/9 read the code from the message this run asked for"
# The code lives in the plain-text part; the envelope around it carries a base64
# message id and a timestamp, either of which can hold a six-digit run.
MESSAGE="$(curl -sS "$MAILPIT_URL/api/v1/message/$MESSAGE_ID")"
CODE="$(
  printf '%s' "$MESSAGE" |
    grep -o '"Text":"[^"]*"' | head -1 |
    grep -oE '[0-9]{6}' | head -1 || true
)"
if [ -z "$CODE" ]; then die "the Mailpit message carried no login code in its text part"; fi

say "3/9 verify the code"
request POST /v1/auth/otp/verify "{\"email\":\"$ADMIN_EMAIL\",\"code\":\"$CODE\"}"
expect_status 200 "otp verify"
TOKEN="$(json_string "$BODY" accessToken)"
if [ -z "$TOKEN" ]; then die "the verify response carried no accessToken"; fi

say "4/9 create the material and the product"
request POST /v1/items \
  '{"sku":"SMOKE-M3-RAW","type":"RAW_MATERIAL","name":"Smoke steel","unitCode":"KG","imageKey":"items/smoke-m3-raw.png"}'
expect_status 201 "create material"
RAW_ID="$(json_string "$BODY" itemId)"
request POST /v1/items \
  '{"sku":"SMOKE-M3-PROD","type":"FINISHED_GOOD","name":"Smoke tank","unitCode":"PCS","imageKey":"items/smoke-m3-prod.png","price":"500000","tankSpec":{"capacityLiters":1000,"shape":"VERTICAL_CYLINDER","color":"blue"}}'
expect_status 201 "create product"
PRODUCT_ID="$(json_string "$BODY" itemId)"

say "5/9 buy 100 KG at 10 (fx 1) so the average is 10"
request POST /v1/suppliers '{"code":"SMOKE-M3-SUP","name":"Smoke supplier"}'
expect_status 201 "create supplier"
SUPPLIER_ID="$(json_string "$BODY" supplierId)"
request POST /v1/purchase-invoices \
  "{\"supplierId\":\"$SUPPLIER_ID\",\"supplierInvoiceNo\":\"SMOKE-M3-1\",\"invoiceDate\":\"2026-08-01\",\"currency\":\"USD\",\"fxRate\":\"1\",\"lines\":[{\"itemId\":\"$RAW_ID\",\"quantity\":\"100\",\"unitPrice\":\"10\"}]}"
expect_status 201 "draft invoice"
INVOICE_ID="$(json_string "$BODY" invoiceId)"
request POST "/v1/purchase-invoices/$INVOICE_ID/confirm" '{}'
expect_status 200 "confirm invoice"

say "6/9 define and activate the recipe (10 KG per unit)"
request POST /v1/boms \
  "{\"itemId\":\"$PRODUCT_ID\",\"lines\":[{\"materialItemId\":\"$RAW_ID\",\"quantityPerUnit\":\"10\"}]}"
expect_status 201 "create recipe"
BOM_ID="$(json_string "$BODY" bomId)"
request POST "/v1/boms/$BOM_ID/activate" '{}'
expect_status 200 "activate recipe"

say "7/9 plan the run (8 good, 1 rejected) and enter 95 KG consumed"
request POST /v1/production-runs \
  "{\"businessDate\":\"2026-08-02\",\"outputs\":[{\"bomId\":\"$BOM_ID\",\"goodQty\":\"8\",\"rejectQty\":\"1\"}]}"
expect_status 201 "create run"
RUN_ID="$(json_string "$BODY" runId)"
request PATCH "/v1/production-runs/$RUN_ID" \
  "{\"materials\":[{\"materialItemId\":\"$RAW_ID\",\"actualQty\":\"95\"}]}"
expect_status 200 "edit the consumption"

say "8/9 complete the run and wait for inventory"
request POST "/v1/production-runs/$RUN_ID/complete" '{}'
expect_status 200 "complete run"
DEADLINE="$(deadline_in "$APPLY_TIMEOUT_SECONDS")"
INVENTORY_STATUS=""
while [ "$(date +%s)" -lt "$DEADLINE" ]; do
  request GET "/v1/production-runs/$RUN_ID"
  INVENTORY_STATUS="$(json_string "$BODY" inventoryStatus)"
  [ "$INVENTORY_STATUS" = "APPLIED" ] && break
  [ "$INVENTORY_STATUS" = "FAILED" ] && die "inventory rejected the run — $BODY"
  sleep 2
done
if [ "$INVENTORY_STATUS" != "APPLIED" ]; then
  die "the run did not reach APPLIED ($INVENTORY_STATUS)"
fi

say "9/9 the balance, the unit cost and the waste report"
# The balances list filters by `search`, not by item id (its contract, as the
# M4 walk records), so the walk reads the row through the SKU it just made.
request GET "/v1/stock/balances?search=SMOKE-M3-PROD&limit=1"
expect_status 200 "product balance"
# Every quantity and cost on this API is a decimal string, so the walk reads
# them as strings (as the M2 walk does) rather than as JSON numbers.
ON_HAND="$(json_string "$BODY" onHand)"
UNIT_COST="$(json_string "$BODY" avgCostBase)"
if [ "$ON_HAND" != "8" ]; then
  die "onHand is $ON_HAND, expected 8"
fi
# 95 KG x 10 = 950 for 8 good units = 118.75 each.
EXPECTED_UNIT="118.75"
if [ "$UNIT_COST" != "$EXPECTED_UNIT" ]; then
  die "avgCostBase is $UNIT_COST, expected $EXPECTED_UNIT"
fi
printf 'balance: onHand=%s, avgCostBase=%s\n' "$ON_HAND" "$UNIT_COST"

request GET "/v1/production-runs/reports/waste?from=2026-08-01&to=2026-08-31"
expect_status 200 "waste report"
# The report answers { rows, totals }: the walk asserts the period's totals, not
# the first run's row, so a second run in the window cannot be mistaken for it.
TOTALS="$(printf '%s' "$BODY" | grep -o '"totals":{[^}]*}' | head -1)"
WASTE="$(json_string "$TOTALS" wasteQty)"
PLANNED="$(json_string "$TOTALS" plannedQty)"
ACTUAL="$(json_string "$TOTALS" actualQty)"
if [ "$PLANNED" != "90" ] || [ "$ACTUAL" != "95" ] || [ "$WASTE" != "5" ]; then
  die "waste report is planned=$PLANNED actual=$ACTUAL waste=$WASTE, expected 90/95/5"
fi
printf 'waste: planned=%s, actual=%s, difference=%s\n' "$PLANNED" "$ACTUAL" "$WASTE"

printf '\nPASS — M3.7 smoke: buy → recipe → run → complete → cost 118.75, waste 5\n'
