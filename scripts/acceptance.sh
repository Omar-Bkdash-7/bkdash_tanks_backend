#!/usr/bin/env bash
#
# Acceptance script for the frozen /v1 contract (docs/tasks/m7.md M7.8).
#
# Runs the reference business scenario end to end against a LIVE environment
# and checks every step. It creates its own master data (category, items,
# supplier, price list, customer, accounts, BOM, worker) and then drives the
# chain that matters: two purchases in two currencies, a production run, a
# credit sale, two payments in two currencies, a return, a wage adjustment, an
# expense, a currency exchange and the two money reports.
#
# Every request body is the one documented in docs/openapi/openapi.json
# (generated from the same zod schemas the services validate with), and every
# reference is the UUID the previous step returned — never a code used as an id.
#
# Required:
#   GATEWAY_URL       base URL of the gateway, e.g. http://localhost:8080/v1
#
# Authentication, one of:
#   ACCESS_TOKEN      a bearer access token with the staff permissions the
#                     scenario needs, or
#   AUTH_EMAIL        an account the script logs in as through the OTP flow.
#                     It reads the code from Mailpit (MAILPIT_API_URL) — the
#                     local/dev setup. On a real deployment, pass ACCESS_TOKEN.
#
# Optional:
#   MAILPIT_API_URL   Mailpit base URL for the OTP login (default below)
#   REPORT_FILE       where the run report is written
#                     (default /tmp/acceptance-report.tsv)
#
# Prerequisites: bash, curl, jq.
#
# Codes carry a per-run suffix, so the script can run twice on one environment
# without a 409 duplicate_code:
#   customer C-ACC-<run> · supplier S-PUR-<run> · items RAW-<run>, FG-<run>
#   price list PL-ACC-<run> · accounts ACC-CASH-<run>, ACC-BANK-<run>
#   worker WK-<run>
#
# Exit 0 = every step passed; exit 1 = at least one divergence.

set -euo pipefail

GATEWAY_URL="${GATEWAY_URL:?GATEWAY_URL is required (e.g. http://localhost:8080/v1)}"
MAILPIT_API_URL="${MAILPIT_API_URL:-http://localhost:8025}"
REPORT_FILE="${REPORT_FILE:-/tmp/acceptance-report.tsv}"
ACCESS_TOKEN="${ACCESS_TOKEN:-}"

command -v curl >/dev/null || { echo 'curl is required' >&2; exit 2; }
command -v jq >/dev/null || { echo 'jq is required' >&2; exit 2; }

# ---- state -----------------------------------------------------------------

FAILURES=0
CHECKS=0
HTTP_STATUS=0
LAST_BODY_FILE="$(mktemp)"
# The status also goes to a file: `body="$(request ...)"` runs in a subshell,
# so a variable set inside request() would be lost to the caller.
LAST_STATUS_FILE="$(mktemp)"
trap 'rm -f "$LAST_BODY_FILE" "$LAST_STATUS_FILE"' EXIT

log() { printf '[acceptance] %s\n' "$*"; }

fail() {
  printf '[acceptance] FAIL: %s\n' "$*" >&2
  FAILURES=$((FAILURES + 1))
}

record() { printf '%s\t%s\n' "$1" "$2" >> "$REPORT_FILE"; }

assert_eq() {
  local label="$1" got="$2" expected="$3"
  CHECKS=$((CHECKS + 1))
  if [ "$got" != "$expected" ]; then
    fail "$label: got '$got', expected '$expected'"
  else
    log "ok: $label"
    record "$label" "$got"
  fi
}

# assert_num <label> <got> <expected>: compares decimal strings as numbers, so
# "0", "0.00" and "0.000000" are the same money value.
assert_num() {
  local label="$1" got="$2" expected="$3" same
  CHECKS=$((CHECKS + 1))
  same="$(awk -v a="$got" -v b="$expected" 'BEGIN { print (a + 0 == b + 0) ? "yes" : "no" }')"
  if [ "$same" != 'yes' ]; then
    fail "$label: got '$got', expected '$expected'"
  else
    log "ok: $label ($got)"
    record "$label" "$got"
  fi
}

# ---- HTTP ------------------------------------------------------------------
#
# request <method> <path> [json-body] [extra curl args...]
#
# Prints the response body on stdout and sets HTTP_STATUS, so the status never
# leaks into the JSON the caller parses. A transport failure sets HTTP_STATUS=0
# and records a failure.

request() {
  local method="$1" path="$2" body="${3:-}"
  shift 3 2>/dev/null || shift 2
  local -a headers=(
    -H "Authorization: Bearer ${ACCESS_TOKEN}"
    -H 'Content-Type: application/json'
    -H 'Accept: application/json'
  )
  local response http_code body_text

  if [ -n "$body" ]; then
    response="$(curl -sS -w '\n%{http_code}' -X "$method" "${headers[@]}" \
      -d "$body" "$@" "$GATEWAY_URL$path")" || {
      HTTP_STATUS=0
      printf '0' > "$LAST_STATUS_FILE"
      fail "HTTP $method $path: transport failure"
      return 1
    }
  else
    response="$(curl -sS -w '\n%{http_code}' -X "$method" "${headers[@]}" \
      "$@" "$GATEWAY_URL$path")" || {
      HTTP_STATUS=0
      printf '0' > "$LAST_STATUS_FILE"
      fail "HTTP $method $path: transport failure"
      return 1
    }
  fi

  http_code="$(printf '%s' "$response" | tail -n1)"
  body_text="$(printf '%s' "$response" | sed '$d')"
  HTTP_STATUS="$http_code"
  printf '%s' "$http_code" > "$LAST_STATUS_FILE"
  printf '%s' "$body_text" > "$LAST_BODY_FILE"
  printf '%s' "$body_text"
}

# last_status: the status of the most recent request, readable from a subshell.
last_status() { cat "$LAST_STATUS_FILE" 2>/dev/null || printf '0'; }

# expect_status <expected-status> <label>
expect_status() {
  local expected="$1" label="$2" status
  status="$(last_status)"
  CHECKS=$((CHECKS + 1))
  if [ "$status" != "$expected" ]; then
    fail "$label: status $status, expected $expected ($(jq -c '.' "$LAST_BODY_FILE" 2>/dev/null || cat "$LAST_BODY_FILE"))"
    return 1
  fi
  log "ok: $label ($expected)"
  return 0
}

# jfield <json> <jq-path>: empty string when absent.
jfield() { printf '%s' "$1" | jq -r "$2 // empty" 2>/dev/null || true; }

# ---- authentication --------------------------------------------------------

login_via_otp() {
  local email="$1" code message_id candidate mail_before login token
  local wait_until deadline
  log "Logging in as $email through the OTP flow"

  # Mailpit's newest message for this address, before we ask for a code: the
  # code we use must be a NEWER one, or a stale message's digits are tried
  # against a live challenge and burn an attempt.
  newest_message_id() {
    curl -sS "$MAILPIT_API_URL/api/v1/search?query=to%3A${email}" \
      | grep -o '"ID":"[^"]*"' | head -1 | cut -d'"' -f4 || true
  }

  mail_before="$(newest_message_id)"
  deadline=$((SECONDS + 180))
  message_id=''
  while [ -z "$message_id" ]; do
    request POST /auth/otp/request "{\"email\":\"$email\"}" >/dev/null || return 1
    case "$(last_status)" in
      202 | 429) log "ok: otp/request ($(last_status))" ;;
      *) fail "otp/request: status $(last_status)"; return 1 ;;
    esac

    wait_until=$((SECONDS + 25))
    while [ "$SECONDS" -lt "$wait_until" ]; do
      candidate="$(newest_message_id)"
      if [ -n "$candidate" ] && [ "$candidate" != "$mail_before" ]; then
        message_id="$candidate"
        break
      fi
      sleep 2
    done

    if [ -z "$message_id" ]; then
      if [ "$SECONDS" -ge "$deadline" ]; then
        fail "login: no new code arrived for $email (is Mailpit at $MAILPIT_API_URL?)"
        return 1
      fi
      log 'the resend damper held the mail back; waiting 61s and asking again'
      sleep 61
    fi
  done

  code="$(curl -sS "$MAILPIT_API_URL/api/v1/message/$message_id" \
    | jq -r '.Text // .HTML // empty' \
    | grep -oE '[0-9]{6}' | head -n1)"
  if [ -z "$code" ]; then
    fail "login: the Mailpit message $message_id carried no code"
    return 1
  fi

  login="$(request POST /auth/otp/verify "{\"email\":\"$email\",\"code\":\"$code\"}")" || return 1
  expect_status 200 'otp/verify' || return 1
  token="$(jfield "$login" '.accessToken')"
  if [ -z "$token" ]; then
    fail 'login: the verify answer carried no accessToken'
    return 1
  fi
  ACCESS_TOKEN="$token"
  log 'Authenticated'
}

if [ -z "$ACCESS_TOKEN" ]; then
  if [ -z "${AUTH_EMAIL:-}" ]; then
    echo 'Either ACCESS_TOKEN or AUTH_EMAIL is required' >&2
    exit 2
  fi
  login_via_otp "$AUTH_EMAIL" || exit 1
fi

# ---- scenario --------------------------------------------------------------

RUN_ID="$(date -u +%H%M%S)"
# The date every document carries and the reports filter on. It is explicit on
# each write because the services otherwise default to the factory's business
# date (Asia/Damascus), which is a day ahead of UTC after 21:00 — a run near
# midnight would book the sale outside the report window.
TODAY="$(date -u +%F)"
SCENARIO_TS="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
: > "$REPORT_FILE"

log "Acceptance scenario started at $SCENARIO_TS (run $RUN_ID)"
log "Gateway: $GATEWAY_URL"

# The reports are per factory business day, so a second run on the same day
# sees the first run's documents too. Reading the baseline first turns every
# money assertion into a delta, which is what makes this walk re-runnable.
baseline="$(request GET "/reports/profit-loss?from=$TODAY&to=$TODAY")" || true
expect_status 200 'profit and loss baseline' || true
revenue_before="$(jfield "$baseline" '.revenue')"
returns_before="$(jfield "$baseline" '.returns')"
expenses_before="$(jfield "$baseline" '.expenses')"
revenue_before="${revenue_before:-0}"
returns_before="${returns_before:-0}"
expenses_before="${expenses_before:-0}"
log "baseline: revenue $revenue_before · returns $returns_before · expenses $expenses_before"

# ---- setup: master data the scenario owns ----------------------------------

log 'Setup 1/4: category and items'

category="$(request POST /categories "{\"name\":\"Acceptance $RUN_ID\"}")" || true
expect_status 201 'category created' || true
category_id="$(jfield "$category" '.category.categoryId')"

category_field="\"categoryId\":\"$category_id\","

raw="$(request POST /items "{\"sku\":\"RAW-$RUN_ID\",\"type\":\"RAW_MATERIAL\",\"name\":\"Raw material $RUN_ID\",\"unitCode\":\"KG\",\"imageKey\":\"items/raw-$RUN_ID.png\",${category_field}\"allowNegative\":false}")" || true
expect_status 201 'raw item created' || true
raw_id="$(jfield "$raw" '.item.itemId')"

# A FINISHED_GOOD must carry its tank specification (contract refine), which is
# what production and the tank-cost report read.
fg="$(request POST /items "{\"sku\":\"FG-$RUN_ID\",\"type\":\"FINISHED_GOOD\",\"name\":\"Finished good $RUN_ID\",\"unitCode\":\"PCS\",\"imageKey\":\"items/fg-$RUN_ID.png\",${category_field}\"price\":\"500000\",\"tankSpec\":{\"capacityLiters\":1000,\"shape\":\"VERTICAL_CYLINDER\",\"color\":\"grey\"}}")" || true
expect_status 201 'finished good created' || true
fg_id="$(jfield "$fg" '.item.itemId')"

if [ -z "$raw_id" ] || [ -z "$fg_id" ]; then
  fail 'setup: an id came back empty, the scenario cannot continue'
  log "Acceptance FAILED: $FAILURES divergence(s)"
  exit 1
fi

log 'Setup 2/4: supplier, price list, customer'

supplier="$(request POST /suppliers "{\"code\":\"S-PUR-$RUN_ID\",\"name\":\"Acceptance supplier $RUN_ID\",\"phone\":\"0990000001\",\"defaultCurrency\":\"SYP\"}")" || true
expect_status 201 'supplier created' || true
supplier_id="$(jfield "$supplier" '.supplier.supplierId')"

price_list="$(request POST /price-lists "{\"code\":\"PL-ACC-$RUN_ID\",\"name\":\"Acceptance list $RUN_ID\",\"isDefault\":false,\"items\":[{\"itemId\":\"$fg_id\",\"currency\":\"SYP\",\"minQty\":\"1\",\"unitPrice\":\"50000\"}]}")" || true
expect_status 201 'price list created' || true
price_list_id="$(jfield "$price_list" '.priceList.priceListId')"

customer="$(request POST /customers "{\"code\":\"C-ACC-$RUN_ID\",\"type\":\"WHOLESALE\",\"name\":\"Acceptance customer $RUN_ID\",\"phone\":\"0993111222\",\"creditLimitBase\":\"100000000\",\"priceListId\":\"$price_list_id\"}")" || true
expect_status 201 'customer created' || true
customer_id="$(jfield "$customer" '.customer.customerId')"
assert_eq 'customer code' "$(jfield "$customer" '.customer.code')" "C-ACC-$RUN_ID"

log 'Setup 3/4: accounts'
cash="$(request POST /accounts "{\"code\":\"ACC-CASH-$RUN_ID\",\"name\":\"Cash SYP $RUN_ID\",\"type\":\"CASH\",\"currency\":\"SYP\",\"openingBalance\":\"0\",\"openingDate\":\"$TODAY\",\"isDefault\":false}")" || true
expect_status 201 'cash account created' || true
cash_id="$(jfield "$cash" '.account.accountId')"

bank="$(request POST /accounts "{\"code\":\"ACC-BANK-$RUN_ID\",\"name\":\"Bank USD $RUN_ID\",\"type\":\"BANK\",\"currency\":\"USD\",\"openingBalance\":\"0\",\"openingDate\":\"$TODAY\",\"isDefault\":false}")" || true
expect_status 201 'bank account created' || true
bank_id="$(jfield "$bank" '.account.accountId')"

if [ -z "$supplier_id" ] || [ -z "$customer_id" ] || [ -z "$cash_id" ] || [ -z "$bank_id" ]; then
  fail 'setup: an id came back empty, the scenario cannot continue'
  log "Acceptance FAILED: $FAILURES divergence(s)"
  exit 1
fi

log 'Setup 4/4: BOM for the finished good'
bom="$(request POST /boms "{\"itemId\":\"$fg_id\",\"name\":\"Acceptance BOM $RUN_ID\",\"lines\":[{\"materialItemId\":\"$raw_id\",\"quantityPerUnit\":\"1\"}]}")" || true
expect_status 201 'BOM created' || true
bom_id="$(jfield "$bom" '.bom.bomId')"
if [ -n "$bom_id" ]; then
  request POST "/boms/$bom_id/activate" '' >/dev/null || true
  expect_status 200 'BOM activated' || true
else
  fail 'BOM: no bomId came back'
fi

# ---- 1) two purchases, two currencies --------------------------------------

log 'Step 1: purchases in USD and SYP, each confirmed into stock'

pi_usd="$(request POST /purchase-invoices "{\"supplierId\":\"$supplier_id\",\"invoiceDate\":\"$TODAY\",\"currency\":\"USD\",\"fxRate\":\"15000\",\"supplierInvoiceNo\":\"PI-001-$RUN_ID\",\"lines\":[{\"itemId\":\"$raw_id\",\"quantity\":\"100\",\"unitPrice\":\"5\"}]}")" || true
expect_status 201 'purchase invoice USD created' || true
pi_usd_id="$(jfield "$pi_usd" '.invoice.invoiceId')"
assert_eq 'purchase invoice USD currency' "$(jfield "$pi_usd" '.invoice.currency')" 'USD'

if [ -n "$pi_usd_id" ]; then
  request POST "/purchase-invoices/$pi_usd_id/confirm" '' -H "Idempotency-Key: acc-pi-usd-$RUN_ID" >/dev/null || true
  expect_status 200 'purchase invoice USD confirmed' || true
fi

pi_syp="$(request POST /purchase-invoices "{\"supplierId\":\"$supplier_id\",\"invoiceDate\":\"$TODAY\",\"currency\":\"SYP\",\"fxRate\":\"1\",\"supplierInvoiceNo\":\"PI-002-$RUN_ID\",\"lines\":[{\"itemId\":\"$raw_id\",\"quantity\":\"200\",\"unitPrice\":\"1000\"}]}")" || true
expect_status 201 'purchase invoice SYP created' || true
pi_syp_id="$(jfield "$pi_syp" '.invoice.invoiceId')"
assert_eq 'purchase invoice SYP currency' "$(jfield "$pi_syp" '.invoice.currency')" 'SYP'

if [ -n "$pi_syp_id" ]; then
  request POST "/purchase-invoices/$pi_syp_id/confirm" '' -H "Idempotency-Key: acc-pi-syp-$RUN_ID" >/dev/null || true
  expect_status 200 'purchase invoice SYP confirmed' || true
fi

# Stock really moved: 100 + 200 units are on hand for the raw material.
balances="$(request GET "/stock/balances?search=RAW-$RUN_ID")" || true
if expect_status 200 'stock balances read'; then
  # The purchase confirmation publishes an event and inventory applies the
  # receipt, so the balance settles a moment after the 200.
  on_hand_for() {
    printf '%s' "$1" | jq -r --arg i "$raw_id" '.balances[] | select(.itemId == $i) | .onHand' | head -n1
  }
  deadline=$((SECONDS + 30))
  on_hand="$(on_hand_for "$balances")"
  while [ "$on_hand" != '300' ] && [ "$SECONDS" -lt "$deadline" ]; do
    sleep 2
    balances="$(request GET "/stock/balances?search=RAW-$RUN_ID")" || break
    on_hand="$(on_hand_for "$balances")"
  done
  assert_num 'raw material on hand after both purchases' "$on_hand" '300'
fi

# ---- 2) production ---------------------------------------------------------

log 'Step 2: a production run that consumes the raw material'
run="$(request POST /production-runs "{\"businessDate\":\"$TODAY\",\"note\":\"acceptance $RUN_ID\",\"outputs\":[{\"bomId\":\"$bom_id\",\"goodQty\":\"50\"}]}")" || true
expect_status 201 'production run created' || true
run_id="$(jfield "$run" '.run.runId')"
assert_num 'production run outputs' "$(printf '%s' "$run" | jq '.run.outputs | length' 2>/dev/null)" '1'

if [ -n "$run_id" ]; then
  request POST "/production-runs/$run_id/start" '' >/dev/null || true
  expect_status 200 'production run started' || true
  request POST "/production-runs/$run_id/complete" "{\"businessDate\":\"$TODAY\"}" >/dev/null || true
  expect_status 200 'production run completed' || true

  completed="$(request GET "/production-runs/$run_id")" || true
  if expect_status 200 'production run read back'; then
    assert_eq 'production run status' "$(jfield "$completed" '.run.status')" 'COMPLETED'

    # The stock move is applied by the inventory service after the completion
    # event, so the run is COMPLETED before inventoryStatus settles.
    deadline=$((SECONDS + 30))
    while [ "$(jfield "$completed" '.run.inventoryStatus')" != 'APPLIED' ] && [ "$SECONDS" -lt "$deadline" ]; do
      sleep 2
      completed="$(request GET "/production-runs/$run_id")" || break
    done
    assert_eq 'production run inventory status' "$(jfield "$completed" '.run.inventoryStatus')" 'APPLIED'
  fi
fi

# ---- 3) credit sale --------------------------------------------------------

log 'Step 3: a credit sale of 10 × 50,000 SYP'
invoice="$(request POST /invoices "{\"customerId\":\"$customer_id\",\"currency\":\"SYP\",\"deliveryMethod\":\"PICKUP\",\"invoiceDate\":\"$TODAY\",\"note\":\"acceptance $RUN_ID\",\"lines\":[{\"itemId\":\"$fg_id\",\"quantity\":\"10\"}]}")" || true
expect_status 201 'invoice created' || true
invoice_id="$(jfield "$invoice" '.invoice.invoiceId')"
assert_eq 'invoice currency' "$(jfield "$invoice" '.invoice.currency')" 'SYP'
assert_num 'invoice total SYP' "$(jfield "$invoice" '.invoice.total')" '500000'

# The line's unit price came from the customer's price list, not from the body.
assert_num 'invoice line unit price' "$(printf '%s' "$invoice" | jq -r '.invoice.lines[0].unitPrice' 2>/dev/null)" '50000'

if [ -n "$invoice_id" ]; then
  request POST "/invoices/$invoice_id/confirm" '{"overrideCredit":false}' -H "Idempotency-Key: acc-inv-$RUN_ID" >/dev/null || true
  if expect_status 200 'invoice confirmed'; then
    # Confirmation is a saga: the endpoint answers with the invoice in
    # CONFIRMING, inventory applies the movements, and its reply moves the
    # invoice to CONFIRMED. Payments, the return and the reports all depend on
    # that state, so settle it first — the same wait the M4 walk performs.
    invoice_status=''
    deadline=$((SECONDS + 120))
    while :; do
      confirmed="$(request GET "/invoices/$invoice_id")" || true
      if [ "$(last_status)" != '200' ]; then
        fail "invoice read while confirming: status $(last_status)"
        break
      fi
      invoice_status="$(jfield "$confirmed" '.invoice.status')"
      if [ "$invoice_status" = 'CONFIRMED' ]; then
        break
      fi
      if [ "$invoice_status" = 'REJECTED' ]; then
        log "invoice rejected: $(jfield "$confirmed" '.invoice.stockError')"
        break
      fi
      if [ "$SECONDS" -ge "$deadline" ]; then
        log "invoice still '$invoice_status' after 120s"
        break
      fi
      sleep 2
    done
    assert_eq 'invoice status' "$invoice_status" 'CONFIRMED'
  fi
fi

# ---- 4) two payments -------------------------------------------------------

log 'Step 4: 200,000 SYP by cash, then 20 USD at 15,000 settling 300,000 SYP'
pay_syp="$(request POST /payments "{\"customerId\":\"$customer_id\",\"tenderCurrency\":\"SYP\",\"tenderAmount\":\"200000\",\"settleCurrency\":\"SYP\",\"paymentDate\":\"$TODAY\",\"method\":\"CASH\",\"accountId\":\"$cash_id\"}" -H "Idempotency-Key: acc-pay-syp-$RUN_ID")" || true
expect_status 201 'payment SYP created' || true
assert_eq 'payment SYP currency' "$(jfield "$pay_syp" '.payment.tenderCurrency')" 'SYP'

pay_usd="$(request POST /payments "{\"customerId\":\"$customer_id\",\"tenderCurrency\":\"USD\",\"tenderAmount\":\"20\",\"fxRate\":\"15000\",\"settleCurrency\":\"SYP\",\"settleAmount\":\"300000\",\"paymentDate\":\"$TODAY\",\"method\":\"BANK_TRANSFER\",\"accountId\":\"$bank_id\"}" -H "Idempotency-Key: acc-pay-usd-$RUN_ID")" || true
expect_status 201 'payment USD created' || true
assert_eq 'payment USD currency' "$(jfield "$pay_usd" '.payment.tenderCurrency')" 'USD'

# 500,000 invoiced − 200,000 − 300,000 settled = a closed balance.
statement="$(request GET "/customers/$customer_id/statement?currency=SYP&from=$TODAY&to=$TODAY")" || true
if expect_status 200 'customer statement SYP'; then
  # 500,000 invoiced − 200,000 − 300,000 settled = a closed balance. The
  # posting is event-driven, so poll before calling it a divergence.
  deadline=$((SECONDS + 30))
  while [ "$(jfield "$statement" '.closingBalance')" != '0' ] && [ "$SECONDS" -lt "$deadline" ]; do
    sleep 2
    statement="$(request GET "/customers/$customer_id/statement?currency=SYP&from=$TODAY&to=$TODAY")" || break
  done
  assert_num 'customer SYP balance after both payments' "$(jfield "$statement" '.closingBalance')" '0'
  log "statement entries: $(printf '%s' "$statement" | jq -c '[.entries[] | {entryType, amount}]' 2>/dev/null)"
fi

# ---- 5) return -------------------------------------------------------------

log 'Step 5: return 2 units to stock'
invoice_line_id="$(printf '%s' "$invoice" | jq -r '.invoice.lines[0].lineId // empty' 2>/dev/null)"
if [ -n "$invoice_line_id" ]; then
  # The idempotency key is a header on this route, not a body field.
  request POST /returns "{\"invoiceId\":\"$invoice_id\",\"returnDate\":\"$TODAY\",\"reason\":\"acceptance $RUN_ID\",\"lines\":[{\"invoiceLineId\":\"$invoice_line_id\",\"quantity\":\"2\",\"condition\":\"RESTOCK\"}]}" -H "Idempotency-Key: acc-rtn-$RUN_ID" >/dev/null || true
  expect_status 201 'return created' || true

  after_return="$(request GET "/invoices/$invoice_id")" || true
  if expect_status 200 'invoice read back after return'; then
    assert_num 'returned quantity on the line' "$(printf '%s' "$after_return" | jq -r '.invoice.lines[0].returnedQty' 2>/dev/null)" '2'
  fi
else
  fail 'return: the invoice carried no lineId'
fi

# ---- 6) wages --------------------------------------------------------------

log 'Step 6: a worker and a bonus adjustment'
worker="$(request POST /workers "{\"code\":\"WK-$RUN_ID\",\"fullName\":\"Acceptance worker $RUN_ID\",\"phone\":\"0995555555\",\"payType\":\"DAILY\",\"payCurrency\":\"SYP\"}")" || true
expect_status 201 'worker created' || true
worker_id="$(jfield "$worker" '.worker.workerId')"

if [ -n "$worker_id" ]; then
  request POST /wage-adjustments "{\"workerId\":\"$worker_id\",\"kind\":\"BONUS\",\"amount\":\"50000\",\"currency\":\"SYP\",\"fxRate\":\"1\",\"businessDate\":\"$TODAY\",\"method\":\"CASH\",\"accountId\":\"$cash_id\",\"reason\":\"acceptance $RUN_ID\"}" >/dev/null || true
  expect_status 201 'wage adjustment created' || true
else
  fail 'worker: no workerId came back'
fi

# ---- 7) expense ------------------------------------------------------------

log 'Step 7: an expense against the first seeded category'
categories="$(request GET /expense-categories)" || true
expense_category_id=''
if expect_status 200 'expense categories listed'; then
  expense_category_id="$(printf '%s' "$categories" | jq -r '.categories[0].categoryId // empty')"
  if [ -z "$expense_category_id" ]; then
    fail 'expense categories: none seeded, so an expense cannot be booked'
  fi
fi

if [ -n "$expense_category_id" ]; then
  request POST /expenses "{\"categoryId\":\"$expense_category_id\",\"accountId\":\"$cash_id\",\"description\":\"Consumables $RUN_ID\",\"amount\":\"100000\",\"currency\":\"SYP\",\"fxRate\":\"1\",\"expenseDate\":\"$TODAY\"}" >/dev/null || true
  expect_status 201 'expense created' || true
fi

# ---- 8) currency exchange --------------------------------------------------

log 'Step 8: 1,500,000 SYP into the USD account at 15,000'
exchange="$(request POST /transfers "{\"fromAccountId\":\"$cash_id\",\"toAccountId\":\"$bank_id\",\"fromAmount\":\"1500000\",\"fxRate\":\"15000\",\"transferDate\":\"$TODAY\",\"note\":\"acceptance exchange $RUN_ID\"}" -H "Idempotency-Key: acc-fx-$RUN_ID")" || true
expect_status 201 'currency exchange created' || true
assert_eq 'exchange from currency' "$(jfield "$exchange" '.transfer.fromCurrency')" 'SYP'
assert_eq 'exchange to currency' "$(jfield "$exchange" '.transfer.toCurrency')" 'USD'
assert_num 'exchange credited USD' "$(jfield "$exchange" '.transfer.toAmount')" '100'

# ---- 9) reports ------------------------------------------------------------

log 'Step 9: the money reports carry their structure and totals'
pl="$(request GET "/reports/profit-loss?from=$TODAY&to=$TODAY")" || true
if expect_status 200 'profit and loss report'; then
  for key in revenue returns costOfGoodsSold grossProfit expenses wages netProfit; do
    if [ "$(printf '%s' "$pl" | jq -r --arg k "$key" 'has($k)' 2>/dev/null)" != 'true' ]; then
      fail "profit and loss: no '$key' field"
    fi
  done
  # Revenue is gross (500,000 invoiced); the 100,000 returned is its own line.
  # The facts are projected, so poll until this run's revenue is in, then
  # compare deltas against the baseline read before the scenario wrote
  # anything.
  delta() { awk -v a="$1" -v b="$2" 'BEGIN { printf "%.2f", a - b }'; }
  deadline=$((SECONDS + 30))
  while { [ "$(delta "$(jfield "$pl" '.revenue')" "$revenue_before")" = '0.00' ] || [ "$(delta "$(jfield "$pl" '.returns')" "$returns_before")" = '0.00' ]; } && [ "$SECONDS" -lt "$deadline" ]; do
    sleep 2
    pl="$(request GET "/reports/profit-loss?from=$TODAY&to=$TODAY")" || break
  done
  assert_num 'revenue added by this run' "$(delta "$(jfield "$pl" '.revenue')" "$revenue_before")" '500000'
  assert_num 'returns added by this run' "$(delta "$(jfield "$pl" '.returns')" "$returns_before")" '100000'
  assert_num 'expenses added by this run' "$(delta "$(jfield "$pl" '.expenses')" "$expenses_before")" '100000'
fi

flow="$(request GET "/reports/cash-flow?from=$TODAY&to=$TODAY")" || true
if expect_status 200 'cash flow report'; then
  for key in accounts currencies netBase; do
    if [ "$(printf '%s' "$flow" | jq -r --arg k "$key" 'has($k)' 2>/dev/null)" != 'true' ]; then
      fail "cash flow: no '$key' field"
    fi
  done
fi

# ---- report ----------------------------------------------------------------

if [ "$FAILURES" -eq 0 ]; then
  log "Acceptance PASSED: $CHECKS checks, run $RUN_ID at $SCENARIO_TS"
  printf 'PASS\t%s\t%s\t%s\n' "$SCENARIO_TS" "$RUN_ID" "$CHECKS" >> "$REPORT_FILE"
  exit 0
fi

log "Acceptance FAILED: $FAILURES divergence(s) out of $CHECKS checks"
printf 'FAIL\t%s\t%s\t%s\n' "$SCENARIO_TS" "$RUN_ID" "$FAILURES" >> "$REPORT_FILE"
exit 1

# ---- cleanup note ----------------------------------------------------------
# Codes carry the run suffix, so a second run never collides. Idempotency keys
# do: the same key with a different body answers 409 key_conflict, so each key
# also carries the run suffix.
