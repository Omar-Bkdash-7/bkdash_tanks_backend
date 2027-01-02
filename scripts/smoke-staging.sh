#!/usr/bin/env bash
#
# scripts/smoke-staging.sh --- the P0.9 staging walk.
#
# It answers one question a phone team asks before every release: does the
# deployed staging stage still let each ROLE sign in and do its own job?
#
#   ADMIN     reads /v1/config, the customer list and the identity route
#   STAFF     five functional permission sets, each with one allowed call and
#             one refused call (the product has STAFF sets, not five roles)
#   CUSTOMER  the pending / active / blocked matrix: /v1/auth/me, /v1/me,
#             the catalog, and an order refused with 409 customer_inactive
#             for pending and blocked; the active customer places and cancels
#   DISPOSABLE CUSTOMER  deletes its own account (P0.8's DELETE /me)
#
# Every call goes over HTTPS to the stage's own hostname --- the same origin the
# app talks to --- so TLS, the Gateway route, the migrations and the seeds are all
# exercised, not just the business logic. Every account also calls
# /v1/auth/me, the identity route the gate names.
#
#   STAGING_BASE_URL=https://staging.example.com \
#   STAGING_MAILBOX_URL=https://mailbox.staging.example.com \
#   ADMIN_EMAIL=... SALES_EMAIL=... WAREHOUSE_EMAIL=... \
#   PRODUCTION_EMAIL=... HR_EMAIL=... FINANCE_EMAIL=... \
#   PENDING_CUSTOMER_EMAIL=... ACTIVE_CUSTOMER_EMAIL=... \
#   BLOCKED_CUSTOMER_EMAIL=... DISPOSABLE_EMAIL=... \
#   bash scripts/smoke-staging.sh
#
# The login code comes from one of two places, never from the repository:
#
#   STAGING_MAILBOX_URL   a Mailpit-compatible API (`/api/v1/search`), which is
#                         what a staging stage should run: the real notification
#                         path delivers into it, so a broken mailer fails here.
#   STAGING_OTP_SUPPORT_URL
#                         a guarded staging-only endpoint that answers
#                         `{"code":"123456"}` for `?email=`; opt-in, and it
#                         exists only while a stage enables it.
#
# Nothing is created that is not cleaned up: the order is cancelled and the
# disposable account deletes itself. A walk that fails midway leaves rows
# behind, which is what the nightly reset is for.
#
# Exit status: 0 = every step passed, non-zero = the first surprise.
set -euo pipefail

BASE_URL="${STAGING_BASE_URL:-}"
MAILBOX_URL="${STAGING_MAILBOX_URL:-}"
MAILBOX_TOKEN="${STAGING_MAILBOX_TOKEN:-}"
OTP_SUPPORT_URL="${STAGING_OTP_SUPPORT_URL:-}"

ADMIN_EMAIL="${ADMIN_EMAIL:-}"
SALES_EMAIL="${SALES_EMAIL:-}"
WAREHOUSE_EMAIL="${WAREHOUSE_EMAIL:-}"
PRODUCTION_EMAIL="${PRODUCTION_EMAIL:-}"
HR_EMAIL="${HR_EMAIL:-}"
FINANCE_EMAIL="${FINANCE_EMAIL:-}"
PENDING_CUSTOMER_EMAIL="${PENDING_CUSTOMER_EMAIL:-}"
ACTIVE_CUSTOMER_EMAIL="${ACTIVE_CUSTOMER_EMAIL:-}"
BLOCKED_CUSTOMER_EMAIL="${BLOCKED_CUSTOMER_EMAIL:-}"
DISPOSABLE_EMAIL="${DISPOSABLE_EMAIL:-}"

READY_TIMEOUT_SECONDS="${READY_TIMEOUT_SECONDS:-60}"
OTP_TIMEOUT_SECONDS="${OTP_TIMEOUT_SECONDS:-60}"
CURL_TIMEOUT_SECONDS="${CURL_TIMEOUT_SECONDS:-20}"

die() { printf '\nFAIL --- %s\n' "$*" >&2; exit 1; }
say() { printf '\n== %s\n' "$*"; }

[ -n "$BASE_URL" ] || die "set STAGING_BASE_URL (the stage's https origin, no trailing slash)"
[ -n "$ADMIN_EMAIL" ] || die "set ADMIN_EMAIL"
[ -n "$SALES_EMAIL" ] || die "set SALES_EMAIL"
[ -n "$WAREHOUSE_EMAIL" ] || die "set WAREHOUSE_EMAIL"
[ -n "$PRODUCTION_EMAIL" ] || die "set PRODUCTION_EMAIL"
[ -n "$HR_EMAIL" ] || die "set HR_EMAIL"
[ -n "$FINANCE_EMAIL" ] || die "set FINANCE_EMAIL"
[ -n "$PENDING_CUSTOMER_EMAIL" ] || die "set PENDING_CUSTOMER_EMAIL"
[ -n "$ACTIVE_CUSTOMER_EMAIL" ] || die "set ACTIVE_CUSTOMER_EMAIL"
[ -n "$BLOCKED_CUSTOMER_EMAIL" ] || die "set BLOCKED_CUSTOMER_EMAIL"
[ -n "$DISPOSABLE_EMAIL" ] || die "set DISPOSABLE_EMAIL"
[ -n "$MAILBOX_URL" ] || [ -n "$OTP_SUPPORT_URL" ] ||
  die "set STAGING_MAILBOX_URL (Mailpit API) or STAGING_OTP_SUPPORT_URL"
case "$BASE_URL" in
  http://*) die "staging must be https; got $BASE_URL (set STAGING_INSECURE_TLS=1 only for a self-signed test stage)" ;;
esac

CURL=(curl -sS --max-time "$CURL_TIMEOUT_SECONDS")
# A stage still on a self-signed certificate is a stage in progress; the opt-in
# keeps the default honest (a real certificate, verified).
if [ "${STAGING_INSECURE_TLS:-0}" = "1" ]; then CURL+=(-k); fi

BODY_FILE="$(mktemp)"
trap 'rm -f "$BODY_FILE"' EXIT

STATUS=""
BODY=""

# The gateway's bodies are flat JSON, so one grep pair reads a string field.
json_string() { printf '%s' "$1" | grep -o "\"$2\":\"[^\"]*\"" | head -1 | cut -d'"' -f4; }

request() { # request METHOD PATH [BODY] [TOKEN]
  local method="$1" path="$2" body="${3:-}" token="${4:-}"
  local args=(-X "$method" -o "$BODY_FILE" -w '%{http_code}' -H 'accept: application/json')
  [ -n "$token" ] && args+=(-H "authorization: Bearer $token")
  if [ -n "$body" ]; then
    args+=(-H 'content-type: application/json' --data "$body")
  fi
  STATUS="$("${CURL[@]}" "${args[@]}" "$BASE_URL$path" || true)"
  BODY="$(cat "$BODY_FILE")"
  [ -n "$STATUS" ] || die "$method $path: no response (is $BASE_URL reachable?)"
}

expect_status() { # expect_status WANT WHAT
  [ "$STATUS" = "$1" ] || die "$2: expected $1, got $STATUS --- $BODY"
}

with_key() { # with_key METHOD PATH BODY TOKEN KEY
  local method="$1" path="$2" body="$3" token="$4" key="$5"
  STATUS="$(
    "${CURL[@]}" -X "$method" -o "$BODY_FILE" -w '%{http_code}' \
      -H 'accept: application/json' -H 'content-type: application/json' \
      -H "authorization: Bearer $token" -H "Idempotency-Key: $key" \
      --data "$body" "$BASE_URL$path" || true
  )"
  BODY="$(cat "$BODY_FILE")"
}

# The login code: from the guarded support endpoint when a stage has one,
# otherwise from the mailbox the notification service actually delivered into.
otp_for() { # otp_for EMAIL -> prints the code
  local email="$1" deadline id code
  deadline=$(($(date +%s) + OTP_TIMEOUT_SECONDS))

  request POST /v1/auth/otp/request "{\"email\":\"$email\"}" ''
  expect_status 202 "otp request for $email"

  while :; do
    if [ -n "$OTP_SUPPORT_URL" ]; then
      code="$(
        "${CURL[@]}" -H "accept: application/json" \
          ${MAILBOX_TOKEN:+-H "authorization: Bearer $MAILBOX_TOKEN"} \
          "$OTP_SUPPORT_URL?email=$email" 2>/dev/null |
          grep -o '"code":"[0-9]*"' | tr -dc '0-9' || true
      )"
    else
      # Mailpit search syntax: to:<address>. Only matching messages come back.
      id="$(
        "${CURL[@]}" -H "accept: application/json" \
          ${MAILBOX_TOKEN:+-H "authorization: Bearer $MAILBOX_TOKEN"} \
          "$MAILBOX_URL/api/v1/search?query=to%3A${email}" 2>/dev/null |
          grep -o '"ID":"[^"]*"' | head -1 | cut -d'"' -f4 || true
      )"
      code=""
      if [ -n "$id" ]; then
        code="$(
          "${CURL[@]}" -H "accept: application/json" \
            ${MAILBOX_TOKEN:+-H "authorization: Bearer $MAILBOX_TOKEN"} \
            "$MAILBOX_URL/api/v1/message/$id" 2>/dev/null |
            grep -oE 'code is: *[0-9]{4,10}' | grep -oE '[0-9]{4,10}' | head -1 || true
        )"
      fi
    fi
    if [ -n "${code:-}" ]; then
      printf '%s' "$code"
      return 0
    fi
    [ "$(date +%s)" -lt "$deadline" ] ||
      die "no login code for $email within ${OTP_TIMEOUT_SECONDS}s (is notification healthy? is the mailbox reachable?)"
    sleep 2
  done
}

login() { # login EMAIL EXPECTED_ROLE -> prints the access token
  local email="$1" role="$2" code token actual
  code="$(otp_for "$email")"
  request POST /v1/auth/otp/verify "{\"email\":\"$email\",\"code\":\"$code\"}" ''
  expect_status 200 "otp verify for $email"
  token="$(json_string "$BODY" accessToken)"
  [ -n "$token" ] || die "verify for $email answered no access token --- $BODY"

  # The gate names the identity route explicitly; it is also where the role
  # claim comes from, so a wrong account fails before any business call.
  request GET /v1/auth/me '' "$token"
  expect_status 200 "/v1/auth/me for $email"
  actual="$(json_string "$BODY" role)"
  [ "$actual" = "$role" ] || die "$email signed in as '$actual', expected '$role'"
  printf '%s' "$token"
}

say "0/8 readiness --- $BASE_URL"
deadline=$(($(date +%s) + READY_TIMEOUT_SECONDS))
while :; do
  request GET /health ''
  [ "$STATUS" = "200" ] && break
  [ "$(date +%s)" -lt "$deadline" ] || die "/health did not answer 200 within ${READY_TIMEOUT_SECONDS}s"
  sleep 2
done
echo "   healthy"

say "1/8 the bootstrap document (no token: an app reads it before login)"
request GET /v1/config ''
expect_status 200 "/v1/config"
API_VERSION="$(json_string "$BODY" apiVersion)"
BASE_CURRENCY="$(json_string "$BODY" baseCurrency)"
[ -n "$API_VERSION" ] || die "/v1/config answered no apiVersion --- $BODY"
[ -n "$BASE_CURRENCY" ] || die "/v1/config answered no baseCurrency --- $BODY"
# The client cross-checks this against its own build; a stage that serves the
# wrong contract version is worse than one that is down.
echo "   apiVersion=$API_VERSION baseCurrency=$BASE_CURRENCY"

say "2/8 ADMIN --- sign in, call /v1/auth/me, read the customer list"
ADMIN_TOKEN="$(login "$ADMIN_EMAIL" ADMIN)"
request GET '/v1/customers?limit=1' '' "$ADMIN_TOKEN"
expect_status 200 "admin customer list"
echo "   admin reads customers"

say "3/8 STAFF permission sets --- one allowed and one refused call per role"
check_staff() { # check_staff EMAIL LABEL ALLOWED_PATH REFUSED_PATH
  local email="$1" label="$2" allowed="$3" refused="$4" token
  token="$(login "$email" STAFF)"
  request GET "$allowed" '' "$token"
  expect_status 200 "$label allowed call"
  request GET "$refused" '' "$token"
  [ "$STATUS" = "403" ] ||
    die "$label reached $refused ($STATUS); the permission catalog is not enforced"
  echo "   $label: allowed $allowed, refused $refused (403)"
}
check_staff "$SALES_EMAIL" sales '/v1/customers?limit=1' '/v1/items?limit=1'
check_staff "$WAREHOUSE_EMAIL" warehouse '/v1/items?limit=1' '/v1/customers?limit=1'
check_staff "$PRODUCTION_EMAIL" production '/v1/equipment' '/v1/customers?limit=1'
check_staff "$HR_EMAIL" hr '/v1/workers?limit=1' '/v1/customers?limit=1'
check_staff "$FINANCE_EMAIL" finance '/v1/expenses?limit=1' '/v1/customers?limit=1'

# login_customer sets CUSTOMER_TOKEN and, on the catalog call, ITEM_ID.
login_customer() { # login_customer EMAIL EXPECTED_STATUS
  local email="$1" expected="$2" provisioning status
  CUSTOMER_TOKEN="$(login "$email" CUSTOMER)"
  request GET /v1/me '' "$CUSTOMER_TOKEN"
  expect_status 200 "/v1/me for $email"
  provisioning="$(json_string "$BODY" provisioning)"
  status="$(json_string "$BODY" status)"
  [ "$provisioning" = "READY" ] ||
    die "$email provisioning is '${provisioning:-absent}', expected READY (P0.5)"
  [ "$status" = "$expected" ] ||
    die "$email sales status is '${status:-absent}', expected '$expected'"
  request GET '/v1/me/catalog?limit=5' '' "$CUSTOMER_TOKEN"
  expect_status 200 "$email catalog"
  ITEM_ID="$(json_string "$BODY" itemId)"
  [ -n "$ITEM_ID" ] || die "the catalog answered no itemId --- the stage's seed has no priced item"
  echo "   $email: $status, catalog readable"
}

refuse_order() { # refuse_order TOKEN LABEL
  local token="$1" label="$2" body
  body="{\"currency\":\"$BASE_CURRENCY\",\"deliveryMethod\":\"PICKUP\",\"requestedDeliveryDate\":\"$PICKUP_DATE\",\"lines\":[{\"itemId\":\"$ITEM_ID\",\"quantity\":\"1\"}]}"
  with_key POST /v1/me/orders "$body" "$token" "staging-smoke-$label-$STAMP"
  [ "$STATUS" = "409" ] || die "$label order create: expected 409, got $STATUS --- $BODY"
  printf '%s' "$BODY" | grep -q 'customer_inactive' ||
    die "$label order create answered 409 without customer_inactive --- $BODY"
  echo "   $label: ordering refused (409 customer_inactive)"
}

STAMP="$(date +%s)-${RANDOM}"
PICKUP_DATE="$(date +%F)"

say "4/8 CUSTOMER ACTIVE --- read the catalog, place and cancel an order"
login_customer "$ACTIVE_CUSTOMER_EMAIL" ACTIVE
ACTIVE_TOKEN="$CUSTOMER_TOKEN"
with_key POST /v1/me/orders \
  "{\"currency\":\"$BASE_CURRENCY\",\"deliveryMethod\":\"PICKUP\",\"requestedDeliveryDate\":\"$PICKUP_DATE\",\"lines\":[{\"itemId\":\"$ITEM_ID\",\"quantity\":\"1\"}]}" \
  "$CUSTOMER_TOKEN" "staging-smoke-$STAMP"
[ "$STATUS" = "201" ] || die "order create: expected 201, got $STATUS --- $BODY"
ORDER_ID="$(json_string "$BODY" orderId)"
[ -n "$ORDER_ID" ] || die "order create answered no orderId --- $BODY"

with_key POST "/v1/me/orders/$ORDER_ID/cancel" '{}' "$CUSTOMER_TOKEN" "staging-smoke-cancel-$STAMP"
expect_status 200 "order cancel"
echo "   order $ORDER_ID placed and cancelled"

say "5/8 CUSTOMER PENDING --- the record exists, ordering is refused"
login_customer "$PENDING_CUSTOMER_EMAIL" PENDING_APPROVAL
refuse_order "$CUSTOMER_TOKEN" pending

say "6/8 CUSTOMER BLOCKED --- the record exists, ordering is refused"
login_customer "$BLOCKED_CUSTOMER_EMAIL" BLOCKED
refuse_order "$CUSTOMER_TOKEN" blocked

say "7/8 /me/* scope --- a foreign order id is 404, never 403"
request GET '/v1/me/orders/00000000-0000-7000-8000-000000000000' '' "$ACTIVE_TOKEN"
[ "$STATUS" = "404" ] || die "a foreign order id answered $STATUS, expected 404"
echo "   scoped, not forbidden"


say "8/8 DISPOSABLE CUSTOMER --- delete its own account"
DISPOSABLE_TOKEN="$(login "$DISPOSABLE_EMAIL" CUSTOMER)"
request DELETE /v1/me '' "$DISPOSABLE_TOKEN"
expect_status 200 "account deletion"
# The token is dead the moment the account is gone; the refresh family too.
request GET /v1/me '' "$DISPOSABLE_TOKEN"
[ "$STATUS" = "401" ] || die "a deleted account still read /me ($STATUS)"
echo "   deleted, and its token no longer works"

printf '\nPASS --- staging smoke: config --- ADMIN --- five STAFF sets --- CUSTOMER pending/active/blocked --- order/cancel --- scoped 404 --- account deletion\n'
