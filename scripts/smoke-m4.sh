#!/usr/bin/env bash
#
# scripts/smoke-m4.sh — the M4.12 acceptance walk (docs/tasks/m4.md):
#
#   buy material → produce → customer order → confirm and reserve → invoice →
#   two payments in two currencies → return, and every figure checked against
#   the table below.
#
#   step                 quantity      unit      amount (SYP)
#   ------------------   -----------   -------   ------------
#   buy raw              100 KG        10        1,000        (fx 1, totalBase 1000)
#   produce              10 good       —         1,000        (100 KG consumed at 10)
#   product unit cost    —             —         100          (1,000 / 10 good)
#   order + invoice      4 PCS         250       1,000        (price list, minQty 1)
#   cogs                 4 PCS         100       400          (4 × unit cost)
#   payment 1            600 SYP       —         600          (tender = settle)
#   payment 2            20 USD @ 20   —         400          (tender USD, settle SYP)
#   return               1 PCS         250       −250         (credit, RESTOCK)
#   ------------------   -----------   -------   ------------
#   stock: raw 0 KG · product 7 PCS · value 700 · average 100
#   invoice: total 1,000 · cogs 400 · paid 1,000 · PAID
#   statement SYP: 1,000 − 600 − 400 − 250 = −250 (the customer is owed 250)
#
#   The arithmetic is the assertion: 10 produced − 4 sold + 1 returned = 7, and
#   the return comes back at cost, so the average does not move.
#
# Everything is HTTP against the platform of `npm run k8s:up` on kind; the
# login code is read from Mailpit, which the wrapper reaches over a
# port-forward:
#
#   npm run k8s:up
#   bash scripts/mailpit-forward.sh scripts/smoke-m4.sh
#
# The prices and the customer are created per run (a STAMP suffix), so the walk
# is re-runnable against one cluster. Running twice within
# AUTH_OTP_RESEND_INTERVAL_SECONDS (60s) hits the auth damper; the script waits
# it out instead of failing.
#
# No jq is assumed. Every step asserts, and the script exits non-zero on the
# first surprise, so `&&` chains and CI steps stay honest.
set -euo pipefail

GATEWAY_URL="${GATEWAY_URL:-http://localhost:8080}"
MAILPIT_URL="${MAILPIT_URL:-http://localhost:8025}"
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
    grep -o "\"$2\":[0-9.]*" | head -1 | cut -d: -f2 || true
}

# "400.0000" and "400" are the same money; compare without trailing zeros.
norm() {
  case "$1" in
    *.*) printf '%s' "$1" | sed 's/0*$//; s/\.$//' ;;
    *) printf '%s' "$1" ;;
  esac
}

expect_number() {
  local actual=$1 expected=$2 what=$3
  if [ "$(norm "$actual")" != "$(norm "$expected")" ]; then
    die "$what is '${actual:-absent}', expected $expected — $BODY"
  fi
}

# The balances list is paged and filters by `search`, not by item id (its
# contract). The first flat object carrying "<field>":"<value>" is the row.
# `object_with` returns it and `field_of` reads one field from it, so the walk
# depends on neither the key order nor the page size.
object_with() {
  printf '%s' "$1" |
    grep -o "{[^{}]*\"$2\":\"$3\"[^{}]*}" | head -1 || true
}

field_of() {
  printf '%s' "$1" |
    grep -o "\"$2\":[^,}]*" | head -1 | cut -d: -f2- | tr -d '"' || true
}

request() {
  local method=$1 path=$2 data=${3:-} key=${4:-}
  local args=(-sS -o "$BODY_FILE" -w '%{http_code}' -X "$method")
  if [ -n "$TOKEN" ]; then args+=(-H "Authorization: Bearer $TOKEN"); fi
  if [ -n "$key" ]; then args+=(-H "Idempotency-Key: $key"); fi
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

# poll_json_field <path> <field> <expected> <what>
# Re-reads one document until the field holds the expected value.
poll_json_field() {
  local path=$1 field=$2 expected=$3 what=$4
  local deadline value=""
  deadline=$(deadline_in "$APPLY_TIMEOUT_SECONDS")
  while :; do
    request GET "$path"
    expect_status 200 "read $what"
    value="$(json_string "$BODY" "$field")"
    if [ "$(norm "$value")" = "$(norm "$expected")" ]; then return 0; fi
    if expired "$deadline"; then
      die "$what stayed '${value:-absent}', expected $expected after ${APPLY_TIMEOUT_SECONDS}s — $BODY"
    fi
    sleep 2
  done
}

say "1/14 wait for the gateway (/health/ready)"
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

say "2/14 request the login code for $ADMIN_EMAIL"
# The resend damper answers 202 even when it sends nothing (a code was issued
# moments ago), so a request is not proof of a mail: the walk asks, waits for a
# NEW message, and asks again until the damper clears — within one deadline.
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
    *) die "otp request answered $STATUS — $BODY" ;;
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

say "3/14 read the code from the message this run asked for"
# The code lives in the plain-text part; the HTML around it carries other
# six-digit numbers (colours, ids), so reading the raw body picks the wrong one.
MESSAGE="$(curl -sS "$MAILPIT_URL/api/v1/message/$MESSAGE_ID")"
CODE="$(
  printf '%s' "$MESSAGE" |
    grep -o '"Text":"[^"]*"' | head -1 |
    grep -oE '[0-9]{6}' | head -1 || true
)"
if [ -z "$CODE" ]; then die "the Mailpit message carried no login code in its text part"; fi

say "4/14 verify the code and hold the ADMIN token"
request POST /v1/auth/otp/verify "{\"email\":\"$ADMIN_EMAIL\",\"code\":\"$CODE\"}"
expect_status 200 "otp verify"
TOKEN="$(json_string "$BODY" accessToken)"
if [ -z "$TOKEN" ]; then die "verify answered no access token — $BODY"; fi
echo "   signed in"

STAMP="$(date +%s)"
# Codes are capped at 20 characters, so they carry only the tail of the stamp.
TAG="$(printf '%s' "$STAMP" | tail -c 7)"
# The factory's calendar day, not the runner's (see scripts/smoke-m5.sh): the
# services file a document under FACTORY_TIMEZONE's day.
DAY="$(TZ="${FACTORY_TIMEZONE:-Asia/Damascus}" date +%Y-%m-%d)"
RAW_SKU="SMOKE4-RAW-${STAMP}"
PRODUCT_SKU="SMOKE4-PRD-${STAMP}"

say "5/14 create the raw material and the product"
request POST /v1/items \
  "{\"sku\":\"$RAW_SKU\",\"type\":\"RAW_MATERIAL\",\"name\":\"Smoke M4 steel\",\"unitCode\":\"KG\",\"imageKey\":\"items/$RAW_SKU.png\"}"
expect_status 201 "create raw material"
RAW_ID="$(json_string "$BODY" itemId)"
request POST /v1/items \
  "{\"sku\":\"$PRODUCT_SKU\",\"type\":\"FINISHED_GOOD\",\"name\":\"Smoke M4 tank\",\"unitCode\":\"PCS\",\"imageKey\":\"items/$PRODUCT_SKU.png\",\"price\":\"500000\",\"tankSpec\":{\"capacityLiters\":1000,\"shape\":\"VERTICAL_CYLINDER\",\"color\":\"blue\"}}"
expect_status 201 "create product"
PRODUCT_ID="$(json_string "$BODY" itemId)"
if [ -z "$RAW_ID" ] || [ -z "$PRODUCT_ID" ]; then die "the items came back without ids — $BODY"; fi

say "6/14 buy 100 KG at 10 SYP (fx 1) — totalBase 1,000"
request POST /v1/suppliers \
  "{\"code\":\"S4S-${TAG}\",\"name\":\"Smoke M4 supplier\"}"
expect_status 201 "create supplier"
SUPPLIER_ID="$(json_string "$BODY" supplierId)"
request POST /v1/purchase-invoices \
  "{\"supplierId\":\"$SUPPLIER_ID\",\"supplierInvoiceNo\":\"SMOKE4-PINV-${STAMP}\",\"invoiceDate\":\"$DAY\",\"currency\":\"SYP\",\"fxRate\":\"1\",\"lines\":[{\"itemId\":\"$RAW_ID\",\"quantity\":\"100\",\"unitPrice\":\"10\"}]}"
expect_status 201 "draft the purchase invoice"
PURCHASE_ID="$(json_string "$BODY" invoiceId)"
expect_number "$(json_string "$BODY" totalBase)" 1000 "the purchase invoice's totalBase"
request POST "/v1/purchase-invoices/$PURCHASE_ID/confirm" '{}'
expect_status 200 "confirm the purchase invoice"
poll_json_field "/v1/purchase-invoices/$PURCHASE_ID" inventoryStatus APPLIED "the purchase's stock movement"

say "7/14 recipe (10 KG per unit), then produce 10 good units"
request POST /v1/boms \
  "{\"itemId\":\"$PRODUCT_ID\",\"lines\":[{\"materialItemId\":\"$RAW_ID\",\"quantityPerUnit\":\"10\"}]}"
expect_status 201 "create the recipe"
BOM_ID="$(json_string "$BODY" bomId)"
request POST "/v1/boms/$BOM_ID/activate" '{}'
expect_status 200 "activate the recipe"
request POST /v1/production-runs \
  "{\"businessDate\":\"$DAY\",\"outputs\":[{\"bomId\":\"$BOM_ID\",\"goodQty\":\"10\"}]}"
expect_status 201 "plan the run"
RUN_ID="$(json_string "$BODY" runId)"
request POST "/v1/production-runs/$RUN_ID/complete" '{}'
expect_status 200 "complete the run"
poll_json_field "/v1/production-runs/$RUN_ID" inventoryStatus APPLIED "the production's stock movement"

say "8/14 stock after production: raw 0, product 10 at 100"
request GET "/v1/stock/balances?search=$RAW_SKU"
expect_status 200 "raw balance"
RAW_ROW="$(object_with "$BODY" itemId "$RAW_ID")"
if [ -z "$RAW_ROW" ]; then die "the raw material is not in its balance page — $BODY"; fi
expect_number "$(field_of "$RAW_ROW" onHand)" 0 "the raw material's onHand"
request GET "/v1/stock/balances?search=$PRODUCT_SKU"
expect_status 200 "product balance"
PRODUCT_ROW="$(object_with "$BODY" itemId "$PRODUCT_ID")"
if [ -z "$PRODUCT_ROW" ]; then die "the product is not in its balance page — $BODY"; fi
expect_number "$(field_of "$PRODUCT_ROW" onHand)" 10 "the product's onHand"
expect_number "$(field_of "$PRODUCT_ROW" avgCostBase)" 100 "the product's average cost"
expect_number "$(field_of "$PRODUCT_ROW" valueBase)" 1000 "the product's stock value"

say "9/14 price list (250 SYP) and the wholesale customer"
request POST /v1/price-lists \
  "{\"code\":\"S4P-${TAG}\",\"name\":\"Smoke M4 list\",\"isDefault\":true,\"items\":[{\"itemId\":\"$PRODUCT_ID\",\"currency\":\"SYP\",\"minQty\":\"1\",\"unitPrice\":\"250\"}]}"
expect_status 201 "create the price list"
PRICE_LIST_ID="$(json_string "$BODY" priceListId)"
request POST /v1/customers \
  "{\"code\":\"S4C-${TAG}\",\"type\":\"WHOLESALE\",\"name\":\"Smoke M4 customer\",\"priceListId\":\"$PRICE_LIST_ID\",\"paymentTermsDays\":30}"
expect_status 201 "create the customer"
CUSTOMER_ID="$(json_string "$BODY" customerId)"
if [ -z "$PRICE_LIST_ID" ] || [ -z "$CUSTOMER_ID" ]; then die "the price list or the customer came back without an id — $BODY"; fi

say "10/14 order 4 PCS, confirm it and wait for the reservation"
request POST /v1/orders \
  "{\"customerId\":\"$CUSTOMER_ID\",\"currency\":\"SYP\",\"deliveryMethod\":\"PICKUP\",\"lines\":[{\"itemId\":\"$PRODUCT_ID\",\"quantity\":\"4\"}]}"
expect_status 201 "create the order"
ORDER_ID="$(json_string "$BODY" orderId)"
expect_number "$(json_string "$BODY" total)" 1000 "the order total (4 × 250 from the list)"
request POST "/v1/orders/$ORDER_ID/confirm" '{}'
expect_status 200 "confirm the order"
poll_json_field "/v1/orders/$ORDER_ID" reservationStatus APPLIED "the order's reservation"

say "11/14 invoice from the order, confirm, and wait for inventory"
request POST /v1/invoices "{\"orderId\":\"$ORDER_ID\"}"
expect_status 201 "create the invoice from the order"
INVOICE_ID="$(json_string "$BODY" invoiceId)"
expect_number "$(json_string "$BODY" total)" 1000 "the invoice total"
request POST "/v1/invoices/$INVOICE_ID/confirm" '{}' "smoke4-confirm-$STAMP"
expect_status 200 "confirm the invoice"
poll_json_field "/v1/invoices/$INVOICE_ID" status CONFIRMED "the invoice"
request GET "/v1/invoices/$INVOICE_ID"
expect_status 200 "read the invoice"
expect_number "$(json_string "$BODY" cogsBase)" 400 "the invoice COGS (4 × 100)"
INVOICE_LINE_ID="$(printf '%s' "$BODY" | grep -o '"lineId":"[^"]*"' | head -1 | cut -d'"' -f4)"
if [ -z "$INVOICE_LINE_ID" ]; then die "the invoice came back without a line id — $BODY"; fi

say "12/14 two payments: 600 SYP, then 20 USD at 20 = 400 SYP"
request POST /v1/payments \
  "{\"customerId\":\"$CUSTOMER_ID\",\"tenderCurrency\":\"SYP\",\"tenderAmount\":\"600\",\"settleCurrency\":\"SYP\",\"method\":\"CASH\"}" \
  "smoke4-pay1-$STAMP"
expect_status 201 "record the SYP receipt"
expect_number "$(json_string "$BODY" unallocated)" 0 "the SYP receipt's unallocated part"
request GET "/v1/invoices/$INVOICE_ID"
expect_status 200 "read the invoice after the first payment"
expect_number "$(json_string "$BODY" paidAmount)" 600 "paidAmount after the first payment"
if [ "$(json_string "$BODY" paymentStatus)" != "PARTIAL" ]; then
  die "the invoice is not PARTIAL after 600 of 1,000 — $BODY"
fi

request POST /v1/payments \
  "{\"customerId\":\"$CUSTOMER_ID\",\"tenderCurrency\":\"USD\",\"tenderAmount\":\"20\",\"fxRate\":\"20\",\"settleCurrency\":\"SYP\",\"settleAmount\":\"400\",\"method\":\"CASH\"}" \
  "smoke4-pay2-$STAMP"
expect_status 201 "record the USD receipt"
expect_number "$(json_string "$BODY" baseAmount)" 400 "the USD receipt's base amount"
expect_number "$(json_string "$BODY" unallocated)" 0 "the USD receipt's unallocated part"
request GET "/v1/invoices/$INVOICE_ID"
expect_status 200 "read the invoice after the second payment"
expect_number "$(json_string "$BODY" paidAmount)" 1000 "paidAmount after the second payment"
if [ "$(json_string "$BODY" paymentStatus)" != "PAID" ]; then
  die "the invoice is not PAID after 1,000 of 1,000 — $BODY"
fi

say "13/14 return 1 PCS RESTOCK — a 250 credit"
request POST /v1/returns \
  "{\"invoiceId\":\"$INVOICE_ID\",\"reason\":\"one tank came back dented\",\"returnDate\":\"$DAY\",\"lines\":[{\"invoiceLineId\":\"$INVOICE_LINE_ID\",\"quantity\":\"1\",\"condition\":\"RESTOCK\"}]}" \
  "smoke4-return-$STAMP"
expect_status 201 "create the return"
RETURN_ID="$(json_string "$BODY" returnId)"
expect_number "$(json_string "$BODY" total)" 250 "the return total (1 × 250)"
expect_number "$(json_string "$BODY" totalBase)" 250 "the return base (fx 1)"
poll_json_field "/v1/returns/$RETURN_ID" inventoryStatus APPLIED "the return's restock"

say "14/14 the table: stock, receivable and the statement"
request GET "/v1/stock/balances?search=$PRODUCT_SKU"
expect_status 200 "product balance after the return"
PRODUCT_ROW="$(object_with "$BODY" itemId "$PRODUCT_ID")"
if [ -z "$PRODUCT_ROW" ]; then die "the product is not in its balance page — $BODY"; fi
expect_number "$(field_of "$PRODUCT_ROW" onHand)" 7 "the product's onHand (10 − 4 + 1)"
expect_number "$(field_of "$PRODUCT_ROW" avgCostBase)" 100 "the product's average cost (a return comes back at cost)"
expect_number "$(field_of "$PRODUCT_ROW" valueBase)" 700 "the product's stock value (7 × 100)"

request GET "/v1/stock/balances?search=$RAW_SKU"
expect_status 200 "raw balance after production"
RAW_ROW="$(object_with "$BODY" itemId "$RAW_ID")"
if [ -z "$RAW_ROW" ]; then die "the raw material is not in its balance page — $BODY"; fi
expect_number "$(field_of "$RAW_ROW" onHand)" 0 "the raw material's onHand (all consumed)"

request GET "/v1/invoices/$INVOICE_ID"
expect_status 200 "read the closed invoice"
if [ "$(json_string "$BODY" paymentStatus)" != "PAID" ]; then
  die "the final invoice is not PAID — $BODY"
fi
expect_number "$(json_string "$BODY" paidAmount)" 1000 "the final paidAmount"
expect_number "$(json_string "$BODY" cogsBase)" 400 "the final COGS"

request GET "/v1/customers/$CUSTOMER_ID/statement?currency=SYP"
expect_status 200 "the customer statement"
# 1,000 invoiced − 600 − 400 paid − 250 returned = −250.
expect_number "$(json_string "$BODY" closingBalance)" -250 "the SYP statement's closing balance"
expect_number "$(json_string "$BODY" openingBalance)" 0 "the SYP statement's opening balance"

printf '\n   raw onHand=0 · product onHand=7 · average=100 · value=700\n'
printf '   invoice total=1000 · cogs=400 · paid=1000 · PAID\n'
printf '   statement SYP: 1000 − 600 − 400 − 250 = −250\n'
printf '\nPASS — M4.12 smoke: buy → produce → order → reserve → invoice →\n'
printf '       two payments in two currencies → return, figures as tabulated\n'
