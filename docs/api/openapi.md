# /v1 contract (OpenAPI)

The `/v1` contract is frozen on every merge. `docs/openapi/openapi.json` is
**generated** from the gateway's Swagger decorators by
`npm run openapi:generate`, and a `Contract check` GitHub Actions job runs on
every pull request that can change it:

1. it regenerates the contract and fails when the committed file is stale, so a
   new route cannot land undocumented;
2. it compares the PR's contract with the one on the base commit and fails on a
   detected breaking change (see `.github/workflows/contract-check.yml` and
   `scripts/contract-diff.mjs`).

This document describes the conventions every route follows: how pagination,
sorting and filtering work, the shared error envelope, the error-code catalog,
the money representation, and the versioning and deprecation policy.

## Start here (the app's first three calls)

1. `GET /v1/config` — **public, no token**. The deployment's bootstrap facts:
   base and secondary currency, the factory time zone, the money and pagination
   limits, the access-token lifetime, the OTP resend interval
   (`auth.otpResendIntervalSeconds`, the seconds between two requests for a
   code — optional in the schema, always sent, like the `Idempotency-Key`
   ADR-084 made optional; absent means a gateway older than the field), and
   `orderStates` (the order state matrix, below). Read it once at
   startup and cache it; it changes only with    a deployment. It answers with an `ETag` and `Cache-Control: public, max-age=0,
   must-revalidate`, so the client revalidates with `If-None-Match` and gets a
   `304` with no body until the deployment changes. There is deliberately no
   `serverTime` in the body: a clock would change the ETag on every request and
   defeat the 304, and nothing reads it yet.
2. `POST /v1/auth/otp/request` then `POST /v1/auth/otp/verify` — the login. The
   verify answer is the token pair.
3. `GET /v1/me` — who the token belongs to: `{ user, customer }`. `customer`
   is `null` when no sales account is linked to the user yet; every `/v1/me/*`
   route then answers `404 not_found` until an admin links one. Show that as
   "account not linked yet", not as a crash.

`GET /v1/auth/me` still exists and answers the raw token claims (no database
read). `GET /v1/me` is the one to use for the profile.

> **The contract file is `docs/openapi/openapi.json`.** If the mobile repo has
> a `03-api-contract.md` (or any other contract note), point it at this file —
> and at `docs/openapi/error-codes.json` for the machine-readable code list —
> instead of restating routes and shapes by hand. Restating them is how the
> copies drift.

## Scope

`/v1` is the only public REST entry of bkdash. It is served by the gateway
(`apps/gateway`) and reflects exactly the routes the gateway exposes
(`apps/gateway/src/app.module.ts`).

- public identity routes (`/v1/auth/*`) are unauthenticated by design;
- every other route requires a bearer JWT (`authAccessToken`);
- roles and permissions narrow individual routes (`@Roles`, `@RequirePermissions`).

Not every internal RPC or service endpoint is in this contract. Only the public
gateway surface is frozen here; internal service-to-service calls live outside
this document. The probes (`/health/live`, `/health/ready`), `/metrics` and the
bare root are infrastructure, not contract, and are excluded from
`openapi.json`.

## Base URLs (`servers`)

`openapi.json` lists every deployment it is published for in `servers`:

```json
"servers": [
  { "url": "https://api.example.com", "description": "Production" },
  { "url": "https://api.staging.example.com", "description": "Staging" }
]
```

- The URL is the **origin only**; every path in the document already carries
  `/v1`, so a client appends the path to the server, not `/v1` + path.
- The list comes from configuration: `GATEWAY_PUBLIC_URLS` is a comma-separated
  list of `url` or `url|description` entries, one per environment the contract
  is published for. `GATEWAY_PUBLIC_URL` (one origin) is still honoured.
- With neither variable set, the file documents `http://localhost:3000` and its
  description says the generation ran without a configured origin. That is the
  truth for a laptop run, and the OpenAPI linter warns about it on purpose: the
  warning disappears only when the committed contract names a real origin.
- `docs/openapi/openapi.json` is currently generated without a staging or
  production origin, because the staging environment (P0.9) does not exist yet.
- Environment selection is a client configuration concern: a staging build
  points its base URL at the staging origin, which is expected to serve the
  same frozen contract. The contract does not branch per environment.

## Permissions (`x-permission`)

Every operation declares `x-permission`, the permission strings the caller's
`permissions` claim must ALL contain:

```json
"/v1/customers": { "get": { "x-permission": ["sales:read"] } }
```

- `[]` means "no permission beyond being signed in" — the `/v1/me/*` and
  `/v1/auth/me` routes, whose scope comes from the token's own customer, not
  from a claim.
- A public operation also has `"security": []` (no token at all):
  `/v1/config`, `/v1/auth/register`, `/v1/auth/otp/*`, `/v1/auth/refresh`,
  `/v1/auth/logout`.
- Where a route narrows the CALLER further (a manual price, a credit-limit
  override), that narrower claim is checked at the edge and answers `403`
  even though the route's own `x-permission` may be sufficient. Those claims
  are named in the operation description.
- `x-permission` is generated from the gateway's own `@RequirePermissions`
  decorators, so it cannot drift from what the guards enforce.

## Conventions

### Paths

- kebab-case, plural nouns for collections: `/customers`, `/invoices`,
  `/purchase-invoices`, `/price-lists`, `/orders`, `/payments`, `/returns`,
  `/suppliers`, `/stock`, `/stock-adjustments`, `/items`, `/workers`,
  `/attendance`, `/wage-adjustments`, `/payroll`, `/equipment`, `/boms`,
  `/production-runs`, `/fuel-usage`, `/production-runs/reports`,
  `/accounts`, `/exchange-rates`, `/expense-categories`, `/expenses`,
  `/transfers`, `/reports`, `/dashboard`, `/me`, `/auth/*`, `/users/*`.
- A single resource is addressed by its id, e.g. `GET /customers/{customerId}`.
- Writes that create or transition a document take an `Idempotency-Key`
  header (8–100 characters). Required on a state transition, optional (but
  recommended) on `POST /v1/me/orders` so the live contract keeps working for
  a client that does not send one — see [Idempotency-Key](#idempotency-key).

### Request and response bodies

- Request bodies are JSON (`application/json`).
- **Every request body and every success response is a named component** in
  `components.schemas`, referenced with `$ref`; no operation carries an inline
  object body. The name comes from the contract schema the route validates
  with — `orderCreateMessageSchema` → `OrderCreateRequest`,
  `orderCreateResponseSchema` → `OrderCreateResponse` — so a DTO used by two
  endpoints is ONE class in the generated client (ADR-086).
- Generation fails when an operation has no model, when a `$ref` does not
  resolve, or when a documented operation has no gateway route, so the naming
  rule cannot rot silently.
- Examples live on the media type, not inside the schema, so a component is a
  shape and every use keeps its own example.
- Collection reads return a page object, not a bare array (see Pagination).
- Single-resource reads wrap the resource in a named field, e.g.
  `{ "customer": {...} }`, `{ "invoice": {...} }`. This keeps the contract
  stable when a read later adds metadata alongside the resource.
- Field semantics follow the existing contracts:
  - absence means "unchanged" and `null` means "cleared" for update bodies
    (the item-update convention used across customers, items, suppliers, etc.);
  - money, price, rate and quantity fields are **decimal strings**, never
    numbers and never floats (see Money).

## Money

All money-like values are JSON **strings holding a decimal number**, never
JSON numbers: a JSON number is a float and loses exactness. There is no minor
unit (no "cents") on the wire and no implicit scaling — `"12500.50"` is
12,500.50 of its currency, and `"12500"` is the same amount. The services
serialize them at a fixed scale (`Money.toString()`), so a response is always
parseable back.

The maximum number of decimals is part of the field's type, matching the
PostgreSQL column in the design documents:

| Field kind | Column | Decimals | Pattern | Example |
|---|---|---|---|---|
| Amount, balance, total, cost, base amount | `dec(18,2)` | 2 | `^\d{1,16}(\.\d{1,2})?$` | `"2000000.00"` |
| Unit price, exchange rate | `dec(18,6)` | 6 | `^\d{1,12}(\.\d{1,6})?$` | `"12500.000000"` |
| Quantity | `dec(18,3)` | 3 | `^\d{1,15}(\.\d{1,3})?$` | `"12.500"` |

Rules the validators enforce (`libs/contracts`):

- an amount accepts at most **2** decimals, a price or rate at most **6**, a
  quantity at most **3**; a request with more is `400` `body_validation`;
- signed values (a ledger amount, an adjustment) carry a leading `-`; the
  request schemas that require a positive value use `amountSchema` without the
  sign, and quantities must be greater than zero;
- an unknown currency is `422` `invalid_currency`, never silently converted;
- the client should keep the value as a string (or a decimal type) end to end.
  Do **not** parse into a Dart `double`: that reintroduces the rounding the
  string exists to avoid.

## Pagination

Every list endpoint returns a page object:

```json
{
  "items": [ ... ],
  "total": 123,
  "limit": 50,
  "offset": 0
}
```

- `limit` and `offset` remain supported on every list endpoint.
- `limit` is capped at the service maximum (currently 200, or 100 on some
  routes such as the stock ledger); values above the cap are rejected as
  `400 query_validation` by the affected routes.
- `offset` is zero-based.
- `total` is the count of matched records **before** pagination. Use
  `offset + items.length < total` to decide whether another page exists.
- Pages are stable for the duration of a single request; newly arriving data
  may appear on the next page.

### Keyset pagination on the large tables

Deep offsets make the database walk and discard every skipped row, so the
large, append-heavy tables also accept a **keyset cursor**:

- `GET /v1/stock/ledger` — cursor over `(occurredAt, id)`;
- `GET /v1/expenses` — cursor over the chosen sort key (`expenseDate` plus
  `createdAt`/`id`, or `amount` plus `id`);
- `GET /v1/transfers` — cursor over the chosen sort key (`transferDate` plus
  `docNo`/`id`, or `fromAmount` plus `id`);
- `GET /v1/exchange-rates/history` — cursor over `(effectiveAt, id)`;
- `GET /v1/customers/{id}/statement` — cursor over
  `(businessDate, occurredAt, id)`.

Each of these replies carries `nextCursor: string | null`. Send the previous
`nextCursor` back as `cursor` to read the next page; `nextCursor: null` means
the page was the last one. The cursor is opaque (base64url of the sort key)
and carries no offset, so a row inserted between two pages can neither appear
twice nor be skipped.

- `cursor` cannot be combined with a non-zero `offset` (`400 query_validation`).
- A cursor that this route (or this sort order) did not issue is
  `400 query_validation` (or `400 body_validation` on an RPC message), never
  a silently empty page.
- `total` still reports the full filtered count for a pager, but keyset
  clients should follow `nextCursor`, not `offset + items.length < total`.

The `audit_trail` table is internal and has no public `/v1` list endpoint, so
it has no cursor contract today.

Client rule: never assume `items.length` equals `limit` means "there is a
next page" — rely on `total` for offset paging and on `nextCursor` for keyset
paging.

## Sorting

Every list endpoint keeps its documented default ordering. Where staff screens
need another order, the route exposes an explicit `sort` query parameter:

- `GET /v1/stock/ledger`: `occurredAt_desc` (default) or `occurredAt_asc`;
- `GET /v1/expenses`: `expenseDate_desc` (default), `expenseDate_asc`,
  `amount_desc` or `amount_asc`;
- `GET /v1/transfers`: `transferDate_desc` (default), `transferDate_asc`,
  `amount_desc` or `amount_asc` (the source `fromAmount`).

An unknown `sort` value is `400 query_validation`. A keyset cursor is tied to
the sort order that issued it: change `sort` and start again from the first
page without `cursor`.

Stable default orderings today (from the routes):

- customers: newest updated first;
- invoices: newest updated first;
- orders: newest updated first;
- payments/receipts: newest first;
- supplier payments: newest first;
- stock history: newest first;
- expenses: newest `expenseDate` first, then `createdAt` newest first;
- transfers: newest `transferDate` first, then `docNo` newest first;
- attendance: newest day first;
- payroll periods: newest first;
- production reports: per-run order (as returned by the service).

If you depend on a particular order, use a route's documented `sort` parameter
or sort in the client; do not assume any unspoken ordering.

## Filtering

Filtering is the set of query parameters an endpoint exposes. There is no
generic search protocol; each list endpoint documents its own filters.

Common filter patterns used across endpoints:

- **text search** — `search` (string, trimmed, max length 120), matches on the
  fields the endpoint documents (often code, name, contact).
- **enumeration filters** — fields like `type`, `status`, `paymentStatus`,
  `deliveryStatus`, `currency`, `format` accept the documented enum values
  only.
- **id filters** — `customerId`, `orderId`, `itemId`, `priceListId`,
  `supplierId` accept a UUID.
- **date windows** — `from` / `to` as `YYYY-MM-DD` for statement and report
  endpoints.
- **limit / offset** — pagination parameters as above.

Query schemas are strict: **an unknown query parameter is rejected** as `400`
`query_validation`, and an unknown enum value is rejected the same way with a
message naming the bad value. Do not send parameters an endpoint does not
document.

Examples of real filter shapes:

- `GET /customers?search=Noor&type=WHOLESALE&status=ACTIVE&priceListId=...&includeMerged=true&limit=50&offset=0`
- `GET /invoices?customerId=...&status=CONFIRMED&paymentStatus=PARTIAL&limit=50&offset=0`
- `GET /customers/{customerId}/statement?currency=SYP&from=2026-01-01&to=2026-04-30&format=JSON`
- `GET /expenses?sort=amount_desc&limit=50&cursor=<previous nextCursor>`
- `GET /stock/ledger?sort=occurredAt_asc&limit=100&cursor=<previous nextCursor>`

## The order state matrix

An order moves through these statuses. The matrix is served in `GET /v1/config`
as `orderStates` (the same object as `ORDER_STATE_MATRIX` in
`libs/contracts/src/sales.ts`), so the app renders exactly the buttons the
backend will accept instead of hardcoding a copy:

| status | customer (`/v1/me/orders`) | staff (`/v1/orders`) |
|---|---|---|
| `DRAFT` | — | `confirm`, `cancel` |
| `REQUESTED` | `cancel` | `confirm`, `cancel`, `reject` |
| `CONFIRMED` | `cancel` | `cancel` |
| `PARTIALLY_INVOICED` | — | — |
| `INVOICED` | — | — |
| `CANCELLED` | — (terminal) | — (terminal) |
| `REJECTED` | — (terminal) | — (terminal) |

- a customer order is created `REQUESTED` (never `DRAFT`); a staff order is
  created `DRAFT`;
- a transition the matrix does not list is refused `409` with the operation's
  own code — `not_confirmable`, `not_cancellable`, `not_rejectable` — never a
  silent no-op;
- `CONFIRMED` can still be cancelled by the customer; once invoiced, an order
  is unwound by a RETURN, not a cancellation (`returns_exist` / `not_cancellable`);
- an order id that belongs to someone else is `404`, never `403`: the scope is
  `not_found`, so the answer leaks nothing about who owns it.

## The `/me/*` state matrix

A signed-in customer is in one of four states, and each `/me/*` route answers
differently. `GET /v1/me` reports the state as a pair:

| `provisioning` | `customer.status` | state | what the app shows |
|---|---|---|---|
| `PENDING` | (customer is `null`) | **not provisioned** | "setting up your account", retry with backoff |
| `READY` | `PENDING_APPROVAL` | **pending approval** | "waiting for approval" |
| `READY` | `ACTIVE` | **active** | the app |
| `READY` | `BLOCKED` | **blocked** | "contact support" |

`provisioning` answers ONE question — does the sales customer record exist.
It does not fold in approval: a record waiting for staff is provisioned, and a
blocked record is provisioned. A `MERGED` tombstone reads as the blocked row.

What each route does per state (the refusal code is the `code` of the error
envelope):

| route | not provisioned | `PENDING_APPROVAL` | `ACTIVE` | `BLOCKED` |
|---|---|---|---|---|
| `GET /me` | 200, `customer: null` | 200 | 200 | 200 |
| `GET /me/catalog` | `404 not_found` | 200 | 200 | 200 |
| `GET /me/orders` | `404 not_found` | 200 | 200 | 200 |
| `GET /me/orders/{orderId}` | `404 not_found` | own orders only, else `404 not_found` | same | same |
| `GET /me/statement` | `404 not_found` | 200 | 200 | 200 |
| `POST /me/orders` | `404 not_found` | `409 customer_inactive` | 201 | `409 customer_inactive` |
| `POST /me/orders/{orderId}/cancel` | `404 not_found` | order state decides (`409 not_cancellable`) | same | same |

Two rules produce the whole table:

- **reads are scoped, not gated**: every `/me/*` route except `GET /me` needs a
  customer to scope to, and answers `404 not_found` without one. A pending or
  blocked customer still reads their own data — refusing a customer sight of
  their own orders is not a security control, it is a support load.
- **writing an order needs an `ACTIVE` customer**: placing an order answers
  `409 customer_inactive` otherwise. Cancelling an existing order is NOT
  gated on customer status; the order's own state decides.

A foreign id is always `404`, never `403`: the scope is `not_found`.

## Read models the apps need (P0.6)

| route | permission | answers |
|---|---|---|
| `GET /expenses` | `finance:read` | paged expenses: date range, account, status |
| `GET /transfers` | `finance:read` | paged transfers: date range, account, status |
| `GET /customers/{id}/exposure` | `sales:read` | the customer's credit exposure in base |
| `GET /reports/receivables-aging` | `reports:read` | open invoices by aging bucket, as of a date |

Every one of them is a READ of a computation a service already owns — the
gateway publishes it rather than recomputing it, because a second definition
of "outstanding" or "overdue" is a number that disagrees with the ledger.

### Exposure: currency and as-of

`GET /customers/{id}/exposure` answers the balances per currency, converted to
base with **the gateway's cached official rate for the secondary currency** —
not a query parameter. The answer echoes the rate in `fxRate` (`null` when no
secondary balance exists, so nobody has to guess whether a conversion
happened). `exposureBase` is the balances in base, `creditLimitBase -
exposureBase` is the headroom (`null` = no limit, `0` = cash only), and
`overLimit` is the same verdict the order guard applies.

*As of now*: the ledger is read at the moment of the call. Two callers cannot
get different answers for the same ledger, and a payment that lands between two
calls changes the figure — which is the point of reading the ledger, not the
report cache.

If the gateway holds no official rate and the customer has a secondary-currency
balance, the call is `422 missing_fx_rate`: it does not guess a rate.

### Receivables aging: the day matters

`GET /reports/receivables-aging?asOf=&currency=&customerId=` returns every
invoice that still owes something with its `daysOverdue` and `bucket`, plus
totals per currency and per bucket. `asOf` defaults to today and is **echoed in
the answer**: the same call tomorrow buckets the same invoice differently, so
the response always says which day it is about.

The rows are not paginated: aging is a total, and a page would make the totals
lie. `currency` and `customerId` narrow the report, they do not page it.

## Exchange rates and customer pricing (P0.3)

| route | permission | answers |
|---|---|---|
| `GET /exchange-rates` | `finance:read` | one row per currency: the latest rate that has taken effect |
| `GET /exchange-rates/current` | `finance:read` | the same answer; the name P0.3 gives it, use this in new clients |
| `GET /exchange-rates/history` | `finance:read` | the rate log, newest first, keyset-paged |
| `POST /exchange-rates` | `rates:write` | records a rate from `effectiveAt` (default now) |

The log is on `/history` rather than on the collection because `GET
/exchange-rates` is published and already answers "the current rate per
currency": giving that path a paged body would be a breaking change a shipped
client cannot survive. `/current` is therefore an alias rather than a move.

A rate is **base units per one unit of the currency**, and the base currency
has no row — it is worth one of itself, which is why setting one is `422
base_currency`.

`current` filters `effectiveAt <= now`. The log does **not**: a future-dated
rate is a queued fact the finance screen must show, and it prices nothing
until its instant arrives.

### Paging the log

`GET /exchange-rates/history?currency=&from=&to=&limit=&cursor=`. `from`/`to` bound
`effectiveAt` inclusively, `limit` defaults to 50 and is capped at 200, and
`from` after `to` is `400 body_validation`.

The cursor is **keyset**, not an offset: it encodes the last row's
`(effectiveAt, id)`, so a rate entered between two pages can neither be
returned twice nor skipped. `nextCursor: null` means the last page; the
client sends the previous `nextCursor` back as `cursor`. A cursor this route
did not issue is `400 body_validation` rather than a silently empty page.

### Who prices a customer order

**The server.** `POST /me/orders` refuses `fxRate` with `422
forbidden_field`, and the order is converted with the official rate that is
current when it is priced; the rate used is stored on the order. The app never
sends one. The decision and its alternatives are ADR-087.

Consequence for the client: a price shown before saving is an estimate. The
converted total is authoritative only after the order is recorded, and the app
should label it that way instead of treating a draft as a quote.

These routes are back-office: a sales reader does not need them, because the
rate it cares about is embedded in the priced documents it already reads.

## Idempotency-Key

Every mutating operation (`POST`, `PUT`, `PATCH`, `DELETE`) documents the
`Idempotency-Key` header. On the five operations below it is **required**;
on every other mutation it is optional, because adding a REQUIRED header to an
operation that is already published would be a breaking change to `/v1`
(ADR-084). The app should send one on every write.

| operation | header |
|---|---|
| `POST /v1/invoices/{invoiceId}/confirm`, `/cancel` | required |
| `POST /v1/me/orders/{orderId}/cancel` | required |
| `POST /v1/payments/cash-sale` | required |
| `POST /v1/returns` | required |
| every other mutation | optional — send one anyway |

Six mutating routes deliberately do not document the header. Each reason is
in `apps/gateway/src/http/idempotency-policy.ts`, and the generator fails if a
mutation is neither covered nor exempt:

| operation | why no replay |
|---|---|
| `POST /v1/auth/otp/request`, `/verify`, `/refresh`, `/register`, `/logout` | the answer carries a single-use credential or sends a new code; replaying it from a shared cache is a credential leak or hides a second send |
| `POST /v1/stock/availability` | POST is the query verb here; it reads stock and writes nothing |

- 8 to 100 characters, unique per user intent. A UUID or
  `<action>-<documentId>-<attempt>` both work; do not reuse a key for a
  different body.
- same key + same body → the first answer is replayed (the stored status,
  `200`/`201`, and body; no second document, no second event);
- same key + different body → `409 key_conflict`;
- same key while the first request is still running → `409
  request_in_progress`; retry the SAME key after a short pause;
- a refused request (a `4xx` business refusal) releases the key, so the same
  key may be retried after the client fixes the data;
- a replayed answer is not a new event: `occurredAt`, document ids and money
  totals are the first attempt's;
- the key is scoped to the caller and the concrete path, so the same key is
  free for another user or another document;
- if the replay store is unavailable the write is refused with `503
  service_unavailable` rather than executed without its guarantee.

The sales/finance money documents also keep the service-side claim in
`idempotency_keys` (ADR-045/048/049), which commits the replay record and the
document in one transaction. The gateway guard runs in front of it and returns
the same `key_conflict` / `request_in_progress` rules, so a client sees one
behaviour on every mutation. ADR-088 records the two-layer decision.

## Error envelope

Every error response uses the same shape (the gateway's global
`AllExceptionsFilter`):

```json
{
  "code": "insufficient_stock",
  "message": "Insufficient stock",
  "details": { "issues": [ ... ] },
  "correlationId": "018f0000-0000-7cc2-9d3e-00000000c001"
}
```

- `code` is the stable machine key. **Clients branch on `code`**, never on
  HTTP status alone and never on `message` text. It is the service refusal
  reason (`insufficient_stock`), the validation source (`body_validation`), or
  an identity/rate-limit code (`invalid_token`, `rate_limited`).
- `message` is the English human-readable text (for logs, support and
  fallback display).
- `details` is optional and code-specific: `details.issues` for schema
  validation (a list of `{ path, message }`), `details.attemptsLeft` for a
  wrong OTP, and so on.
- `correlationId` ties the response to the server logs; quote it in a bug
  report.
- The Arabic message for each code is in the catalog below. The app may ship
  its own copy, but this table is the source of truth and it mirrors
  `libs/common/src/errors/error-catalog.ts`.

HTTP status still matters for flow control (retry, back off, re-authenticate):
`4xx` is not retryable except `429`, and `5xx` is.

### Status rules

- **400** — the request was malformed: body, query, path or header failed its
  schema. Top-level codes: `body_validation`, `query_validation`,
  `path_validation`, `header_validation`. Each entry of `details.issues` also
  carries a per-field `code` (the rows below marked "field issue").
- **401 / 403** — no token, a bad or revoked token, or a permission the caller
  does not hold.
- **404** — the addressed resource does not exist (`*_not_found`).
- **409** — the request clashes with the stored state: a duplicate code, a
  version or state conflict, an already-voided document.
- **422** — the request was well formed but a business rule refuses it:
  insufficient stock, an unknown item, an invalid currency, an invalid
  exchange rate.
- **429** — rate limited; retry after the window.
- **500 / 503** — internal failure or a dependency that did not answer.

## Error-code catalog

Each entry: the stable `code`, its HTTP status, the English message on the
wire, the reference Arabic translation for the app, and the situation.
`message` wording may change; `code` and status may not (see Breaking changes).

### Request validation (400)

| code | status | English message | Arabic message | notes |
|---|---|---|---|---|
| `body_validation` | 400 | Body failed schema validation | فشل جسم الطلب في التحقق | `details.issues` lists `{ path, code, message }`. |
| `query_validation` | 400 | Query failed schema validation | فشل معاملات الاستعلام في التحقق | Includes an unknown query parameter (strict schemas). |
| `path_validation` | 400 | A path parameter is invalid | معامل مسار غير صالح | Mostly a malformed UUID. |
| `header_validation` | 400 | A required header is missing or invalid | عنوان مطلوب مفقود أو غير صالح | E.g. missing `Idempotency-Key`. |
| `required` | 400 | A required field is missing | حقل مطلوب مفقود | Field issue: the key was absent. |
| `invalid_type` | 400 | The value has the wrong type | قيمة من نوع غير صحيح | Field issue: e.g. a number where a decimal string is expected. |
| `too_small` | 400 | The value is below the minimum | القيمة أقل من الحد الأدنى | Field issue: length, size or numeric floor. |
| `too_big` | 400 | The value is above the maximum | القيمة أعلى من الحد الأقصى | Field issue: length, size or numeric ceiling. |
| `invalid_string` | 400 | The text does not match the required format | النص لا يطابق الصيغة المطلوبة | Field issue: pattern, UUID, date or E.164 format. |
| `not_multiple_of` | 400 | The value is not a permitted multiple | القيمة ليست من مضاعفات مسموحة | Field issue: a step constraint. |
| `unrecognized_keys` | 400 | The object has fields this request does not accept | يحتوي الكائن على حقول لا يقبلها الطلب | Field issue: an unknown key in a strict object. |
| `invalid_union` | 400 | The value matches none of the accepted shapes | القيمة لا تطابق أي شكل مقبول | Field issue: a discriminated body or the error envelope itself. |
| `invalid_value` | 400 | The value is not one of the accepted values | القيمة ليست من القيم المقبولة | Field issue: a literal or enum mismatch; also the field-code fallback. |
| `custom` | 400 | A field rule refused the value | رفضت قاعدة الحقل القيمة | Field issue: a `.refine()` rule, e.g. `from` after `to`. |

### Identity and rate limiting

| code | status | English message | Arabic message | notes |
|---|---|---|---|---|
| `missing_token` | 401 | Missing bearer token | لم يتم إرسال رمز الوصول | Unauthenticated route reached without a token. |
| `invalid_token` | 401 | Invalid or revoked access token | رمز الوصول غير صالح أو ملغى | Expired, malformed, revoked, or a replayed refresh token. |
| `expired_token` | 401 | Access token expired | انتهت صلاحية رمز الوصول | Use `/auth/refresh` before retrying. |
| `invalid_code` | 401 | Invalid or expired code | الرمز غير صالح أو منتهي الصلاحية | Wrong OTP; `details.attemptsLeft` when known. |
| `customer_required` | 401 | A signed-in customer is required | يلزم تسجيل دخول عميل | A `/me/*` route with a non-customer token. |
| `forbidden` | 403 | The caller does not have the required permission | ليس لدى المُتصل الصلاحية المطلوبة | Role or permission missing. |
| `account_not_deletable` | 403 | This account cannot be deleted from the customer app | لا يمكن حذف هذا الحساب من تطبيق العميل | STAFF/ADMIN accounts are retired through user management. |
| `otp_locked` | 429 | Too many attempts, request a new code | محاولات كثيرة جدًا، اطلب رمزًا جديدًا | The attempt budget for this code is spent. |
| `rate_limited` | 429 | Too many attempts, please try again later | تمّت العديد من المحاولات، حاول لاحقًا | Retryable. |
| `route_budget_spent` | 429 | Route budget spent for this window | نفدت ميزانية هذا المسار لهذه النافذة | Retryable, per-window. |
| `registration_budget_spent` | 429 | Registration budget spent for this window | نفدت ميزانية التسجيل لهذه النافذة | Retryable, per-window. |

### Not found (404)

| code | status | English message | Arabic message | notes |
|---|---|---|---|---|
| `not_found` | 404 | No matching resource | لا يوجد مورد مطابق | Generic not-found reason. |
| `category_in_use` | 409 | The category is still used by items | الفئة مستخدمة في أصناف | `DELETE /v1/categories/{categoryId}` when items still reference it. |
| `record_not_found` | 404 | No matching resource | لا يوجد مورد مطابق | The service-level generic. |
| `customer_not_found` | 404 | Customer not found | العميل غير موجود | |
| `supplier_not_found` | 404 | Supplier not found | المورد غير موجود | |
| `item_not_found` | 404 | Item not found | الصنف غير موجود | |
| `invoice_not_found` | 404 | Invoice not found | الفاتورة غير موجودة | |
| `order_not_found` | 404 | Order not found | الطلب غير موجود | |
| `payment_not_found` | 404 | Payment not found | الدفعة غير موجودة | |
| `return_not_found` | 404 | Return not found | الإرجاع غير موجود | |
| `transfer_not_found` | 404 | Transfer not found | التحويل غير موجود | |
| `worker_not_found` | 404 | Worker not found | العامل غير موجود | |
| `user_not_found` | 404 | User not found | المستخدم غير موجود | Identity administration. |
| `period_not_found` | 404 | Payroll period not found | فترة الرواتب غير موجودة | |
| `unknown_customer` | 404 | Unknown customer | عميل غير معروف | An order or read naming a customer that does not exist. |
| `run_not_found` | 404 | No such production run | لا يوجد تشغيل إنتاج بهذا المعرّف | |
| `recipe_not_found` | 404 | No such recipe | لا توجد وصفة بهذا المعرّف | A BOM/recipe id that does not exist. |
| `equipment_not_found` | 404 | No such equipment | لا توجد معدة بهذا المعرّف | |
| `fuel_item_not_found` | 404 | No such fuel item | لا يوجد صنف وقود بهذا المعرّف | The fuel item id is not a stocked item. |

### Conflict (409)

| code | status | English message | Arabic message | notes |
|---|---|---|---|---|
| `duplicate_sku` | 409 | The SKU is already used | رمز الصنف مُستخدم بالفعل | |
| `duplicate_barcode` | 409 | The barcode is already used | الباركود مُستخدم بالفعل | |
| `duplicate_code` | 409 | The code is already used | الرمز مُستخدم بالفعل | Unique code (customer, supplier, account, price list, …). |
| `duplicate_item` | 409 | The item is already on this document | الصنف موجود بالفعل في هذا المستند | |
| `duplicate_record` | 409 | The record already exists | السجل موجود بالفعل | E.g. a second attendance row for one day. |
| `duplicate_period` | 409 | The payroll period overlaps an existing one | فترة الرواتب تتداخل مع فترة موجودة | |
| `duplicate_default` | 409 | A default already exists for this currency | يوجد حساب افتراضي بالفعل لهذه العملة | |
| `duplicate_email` | 409 | Email already registered | البريد الإلكتروني مسجّل بالفعل | Identity registration. |
| `duplicate_phone` | 409 | Phone already registered | رقم الهاتف مسجّل بالفعل | Identity registration. |
| `duplicate_user` | 409 | A user for this contact already exists | مستخدم لهذه القناة موجود بالفعل | Identity registration. |
| `not_staff` | 409 | The user is not a staff account | المستخدم ليس حساب موظف | User administration. |
| `pending_activation` | 409 | The account is still pending activation | الحساب ما زال بانتظار التفعيل | User administration. |
| `version_conflict` | 409 | The document changed since it was read | تغيّر المستند منذ قراءته | Send the new `version`. |
| `sku_immutable` | 409 | The SKU cannot be changed after creation | لا يمكن تغيير رمز الصنف بعد إنشائه | |
| `unit_immutable` | 409 | The unit cannot be changed after creation | لا يمكن تغيير الوحدة بعد إنشائها | |
| `not_draft` | 409 | The document is not a draft | المستند ليس مسودة | |
| `not_confirmed` | 409 | The document is not confirmed | المستند غير مؤكد | |
| `not_failed` | 409 | The document is not in a failed state | المستند ليس في حالة فشل | Retry of a saga step. |
| `already_voided` | 409 | The document is already voided | المستند ملغى بالفعل | |
| `already_opened` | 409 | The account is already opened | الحساب مفتوح بالفعل | Go-live opening balance. |
| `already_paid` | 409 | The document is already paid | المستند مدفوع بالفعل | |
| `already_applied` | 409 | The adjustment is already applied | التسوية مطبّقة بالفعل | |
| `already_cancelled` | 409 | The document is already cancelled | المستند ملغى بالفعل | |
| `partially_recovered` | 409 | Part of this advance was already recovered by payroll | تم استرداد جزء من هذه السلفة عبر الرواتب | |
| `payments_allocated` | 409 | Payments are allocated to this document | مبالغ مُخصّصة لهذا المستند | Prevents cancel of an invoice with payments. |
| `entries_exist` | 409 | Ledger entries exist for this document | توجد قيود دفتر لهذا المستند | |
| `key_conflict` | 409 | Idempotency key reused with a different body | إعادة استخدام مفتاح التكرار مع جسم مختلف | Idempotent operation. |
| `request_in_progress` | 409 | An identical request is still in progress | طلب مطابق قيد التنفيذ | Retry the same key after a short wait. |
| `credit_limit_exceeded` | 409 | Credit limit exceeded | تجاوز حد الائتمان | Invoice confirm with exposure. |
| `state_conflict` | 409 | The document is not in a state that allows this action | المستند ليس في حالة تسمح بهذا الإجراء | Wrong invoice/order/return state. |
| `returns_exist` | 409 | Returns exist for this document | إرجاعات موجودة لهذا المستند | Prevents cancel of an invoice with returns. |
| `not_calculated` | 409 | The payroll period has not been calculated | لم تُحسب فترة الرواتب بعد | |
| `not_approved` | 409 | The payroll period is not approved | فترة الرواتب غير معتمدة | |
| `customer_inactive` | 409 | The customer account is not active | حساب العميل غير نشط | Order create/confirm for a suspended customer. |
| `balance_not_zero` | 409 | The account cannot be deleted while a balance is not zero | لا يمكن حذف الحساب مع وجود رصيد غير صفري | `DELETE /v1/me`; any currency with a non-zero ledger sum. |
| `open_orders` | 409 | The account cannot be deleted while orders are open | لا يمكن حذف الحساب مع وجود طلبات مفتوحة | `DELETE /v1/me`; order in DRAFT/REQUESTED/CONFIRMED/PARTIALLY_INVOICED. |
| `not_confirmable` | 409 | The order is not in a state that can be confirmed | الطلب ليس في حالة تسمح بالتأكيد | See the order state matrix. |
| `not_cancellable` | 409 | The order is not in a state that can be cancelled | الطلب ليس في حالة تسمح بالإلغاء | Invoiced orders are unwound by a return. |
| `not_rejectable` | 409 | The order is not in a state that can be rejected | الطلب ليس في حالة تسمح بالرفض | Only a REQUESTED order. |
| `empty_order` | 409 | The order has no lines | الطلب بلا أسطر | Confirm/cancel of an order with no lines. |

### Business refusal (422)

| code | status | English message | Arabic message | notes |
|---|---|---|---|---|
| `unknown_unit` | 422 | Unknown unit | وحدة غير معروفة | |
| `unknown_category` | 422 | Unknown category | فئة غير معروفة | |
| `unit_not_allowed` | 422 | The unit is not set for this item type | الوحدة غير محددة لنوع الصنف | The unit's `itemTypes` does not include the item's type. |
| `category_not_allowed` | 422 | The category is not set for this item type | الفئة غير محددة لنوع الصنف | The category's `itemType` is another item type. |
| `unknown_item` | 422 | Unknown item | صنف غير معروف | |
| `unknown_worker` | 422 | Unknown worker | عامل غير معروف | |
| `invalid_currency` | 422 | Invalid currency | عملة غير صالحة | Currency not in the allowed set. |
| `invalid_line` | 422 | A document line is invalid | سطر مستند غير صالح | |
| `invalid_amount` | 422 | Invalid amount | مبلغ غير صالح | |
| `forbidden_field` | 422 | A field in this request is set by the server | حقل في هذا الطلب تحدده الخدمة فقط | E.g. `fxRate`, `discountAmount` or `taxAmount` on a customer order; `details` names it. |
| `archived` | 422 | The record is archived and cannot change | السجل مؤرشف ولا يمكن تعديله | |
| `merged_customer` | 422 | The customer was merged into another customer | تم دمج العميل في عميل آخر | |
| `self_merge` | 422 | A customer cannot be merged into itself | لا يمكن دمج العميل في نفسه | |
| `target_has_user` | 422 | The target customer already has a login | العميل الهدف لديه حساب دخول بالفعل | Merge target selection. |
| `target_not_available` | 422 | The target customer cannot be merged into | لا يمكن الدمج في العميل الهدف | Already merged or blocked. |
| `empty_invoice` | 422 | An invoice needs at least one line | الفاتورة تحتاج بندًا واحدًا على الأقل | |
| `empty_return` | 422 | A return needs at least one line | المرتجع يحتاج بندًا واحدًا على الأقل | |
| `nothing_to_invoice` | 422 | There is nothing left to invoice | لا يوجد ما يمكن فوترته | Every ordered quantity is already invoiced. |
| `order_not_invoiceable` | 422 | The order cannot be invoiced in its current state | لا يمكن فوترة الطلب في حالته الحالية | |
| `order_not_confirmed` | 422 | The order is not confirmed | الطلب غير مؤكد | |
| `invoice_not_confirmed` | 422 | The invoice is not confirmed | الفاتورة غير مؤكدة | |
| `over_invoiced` | 422 | The quantity exceeds what the order allows | الكمية تتجاوز ما يسمح به الطلب | |
| `unknown_order` | 422 | Unknown order | طلب غير معروف | |
| `unknown_price_list` | 422 | Unknown price list | قائمة أسعار غير معروفة | |
| `unknown_line` | 422 | Unknown line | بند غير معروف | |
| `lines_not_allowed` | 422 | This request does not take lines | هذا الطلب لا يقبل بنودًا | |
| `duplicate_item_tier` | 422 | The item already has a tier for this quantity | للصنف شريحة لهذه الكمية بالفعل | Price-list tiers. |
| `currency_mismatch` | 422 | The currency does not match the document | العملة لا تطابق المستند | |
| `customer_mismatch` | 422 | The record belongs to another customer | السجل يخص عميلًا آخر | A `/me` route asked for a foreign document. |
| `tank_spec_required` | 422 | A tank needs its specification | الخزان يحتاج مواصفاته | |
| `tank_spec_not_allowed` | 422 | Only a tank takes a specification | المواصفات للخزانات فقط | |
| `image_required` | 422 | An item needs an image before it can be saved | يحتاج الصنف إلى صورة قبل حفظه | A legacy item without an image must supply `imageKey`. |
| `duplicate_line` | 422 | The same line appears more than once | البند نفسه متكرر | |
| `duplicate_material` | 422 | The same input material appears more than once | المادة الداخلة نفسها متكررة | |
| `duplicate_output` | 422 | The same output appears more than once | الناتج نفسه متكرر | |
| `invalid_quantity` | 422 | The quantity is invalid | الكمية غير صالحة | |
| `not_planned` | 422 | The run is not in the planned state | التشغيل ليس في حالة التخطيط | |
| `not_editable` | 422 | The document is not editable in its current state | المستند غير قابل للتعديل في حالته الحالية | |
| `not_completable` | 422 | The run cannot be completed in its current state | لا يمكن إكمال التشغيل في حالته الحالية | |
| `not_registered` | 422 | The consumption is not registered yet | الاستهلاك غير مسجل بعد | |
| `not_resendable` | 422 | The run cannot be re-sent in its current state | لا يمكن إعادة إرسال التشغيل في حالته الحالية | |
| `not_reversible` | 422 | The run cannot be reversed in its current state | لا يمكن عكس التشغيل في حالته الحالية | |
| `not_voidable` | 422 | The document cannot be voided in its current state | لا يمكن إلغاء المستند في حالته الحالية | Fuel log void. |
| `recipe_not_active` | 422 | The recipe is not active | الوصفة غير مفعّلة | |
| `unknown_account` | 422 | Unknown account | حساب غير معروف | |
| `inactive_account` | 422 | The account is not active | الحساب غير مفعّل | |
| `same_account` | 422 | The source and destination accounts are the same | حساب المصدر والوجهة نفسه | |
| `unknown_material` | 422 | Unknown material | مادة غير معروفة | |
| `invalid_fx_rate` | 422 | Invalid exchange rate | سعر صرف غير صالح | |
| `invalid_allocation` | 422 | Invalid payment allocation | تخصيص دفعة غير صالح | |
| `allocation_exceeds_outstanding` | 422 | The allocation exceeds the outstanding amount | التخصيص يتجاوز المبلغ المتبقي | |
| `allocation_exceeds_payment` | 422 | The allocation exceeds the payment amount | التخصيص يتجاوز مبلغ الدفعة | |
| `invalid_movement` | 422 | Invalid stock movement | حركة مخزون غير صالحة | |
| `invalid_body` | 422 | Request body was invalid for business rules | جسم الطلب غير صالح لقاعدة تجارية | |
| `invalid_query` | 422 | A query parameter value is invalid | قيمة معامل استعلام غير صالحة | A value the schema accepts but a rule does not. |
| `invalid_range` | 422 | Invalid date range | نطاق تاريخ غير صالح | |
| `invalid_period` | 422 | Invalid period | فترة غير صالحة | |
| `insufficient_stock` | 422 | Insufficient stock | المخزون غير كافٍ | Stock cannot go below zero. |
| `nothing_to_restock` | 422 | Nothing left to restock | لا يوجد ما يُعاد إلى المخزون | |
| `exceeds_sold_quantity` | 422 | The return exceeds the sold quantity | الإرجاع يتجاوز الكمية المباعة | |
| `missing_cost` | 422 | The item has no cost attached | للمنتج لا تكلفة مرفقة | Return validation. |
| `missing_rate` | 422 | A rate is required for this worker | معدل الأجر مطلوب لهذا العامل | |
| `missing_fx_rate` | 422 | An exchange rate is required | سعر الصرف مطلوب | |
| `no_price_list` | 422 | No price list is assigned to the customer | لا توجد قائمة أسعار مخصّصة للعميل | Order/invoice creation. |
| `base_currency` | 422 | The base currency has no exchange rate | العملة الأساسية ليس لها سعر صرف | `POST /exchange-rates` with the base currency. |
| `archived_item` | 422 | The item is archived | الصنف مؤرشف | Order/invoice line naming an archived item. |
| `unsupported_currency` | 422 | The currency is not supported by this deployment | العملة غير مدعومة في هذا النشر | Only `config.currencies` are accepted. |
| `no_price` | 422 | No price applies to this item for this customer | لا يوجد سعر ينطبق على هذا الصنف لهذا العميل | No price-list tier and no manual price. |

### Infrastructure

| code | status | English message | Arabic message | notes |
|---|---|---|---|---|
| `internal_error` | 500 | An internal error occurred | حدث خطأ داخلي | Retry once, then contact support. |
| `service_unavailable` | 503 | A dependent service did not answer | خدمة معتمدة لم ترد | Retry with backoff; the gateway returns `503` for a dead broker. |

### The catalog as data

The same catalog is generated as JSON for the app:

```bash
npm run errors:generate   # writes docs/openapi/error-codes.json
npm run errors:check      # fails when the committed file is stale
```

`docs/openapi/error-codes.json` maps each `code` to `{ status, en, ar }`, so
the client can bundle one file and translate by code instead of parsing this
table. It is generated from `libs/common/src/errors/error-catalog.ts`, and a
unit test (`libs/common/src/errors/error-catalog.spec.ts`) fails when this
table, the catalog and the JSON disagree — a code cannot be documented but
unhandled, or handled but undocumented.

Status and code are both stable. If a message needs to change wording, it must
not change the `code` or the HTTP status, and it must keep the same semantic
meaning. A new code must be added to this table **and** to
`libs/common/src/errors/error-catalog.ts`, then the JSON regenerated.

## Account deletion and retention (P0.8)

`DELETE /v1/me` accepts no body and no id: the scope is the token's `sub`.
Sales answers first (`sales.customers.deletion-check`), then auth performs the
erasure in one transaction. Two refusals are stable:

| code | when |
|---|---|
| `409 balance_not_zero` | the customer's ledger sums to a non-zero amount in **any** currency. Currency sums are not netted against each other. |
| `409 open_orders` | an order is still `DRAFT`, `REQUESTED`, `CONFIRMED` or `PARTIALLY_INVOICED`. |

The check is a pre-flight, not a distributed transaction: the session is
revoked in the same transaction that anonymises the account, so no further
self-service write can arrive afterwards.

**Anonymised or removed**

- `users.email` → `deleted-<userId>@deleted.invalid` (RFC 2606 reserved TLD)
- `users.phone` → `+0` + digits (not a routable E.164 number)
- `users.fullName` → `Deleted user`; `status` → `SUSPENDED`; verification and
  last-login timestamps cleared
- every refresh token: revoked, with `ip`, `userAgent` and `deviceName`
  cleared; every past `auth_events.email` cleared
- the customer master row: `contactName`, `phone`, `email`, `address`, `city`,
  `notes`, `taxNumber` cleared; name → `Deleted customer <code>`; price list
  and payment terms cleared, credit limit set to `0` (cash only); status →
  `BLOCKED`

**Retained (financial record)**

The `users.id`, the customer `id`/`code`, every `customer_ledger_entries` row,
every order, invoice, payment and return, and the `audit_trail` rows stay
exactly as they were. Document snapshots (`Invoice.customerName`,
`customerPhone`) are part of the immutable document and are retained with it.
The ledger is the authoritative financial history and is never rewritten by an
erasure.

Financial documents and their snapshots are kept for the statutory accounting
period (indefinitely in v1; no purge job is scheduled). Auth security audit
rows are kept without the email address; revoked refresh-token rows expire on
their original `expiresAt`. A re-registration creates a NEW user and customer:
the erased row remains as the historical counterparty and is never re-linked.
Notification delivery rows (`notifications`) are a send ledger and keep the
address they were sent to; they are not linked to `userId` in v1, so this
erasure does not rewrite them (ADR-085).

## Breaking changes

A breaking change for the `/v1` contract is any of:

- removing a path that existed before;
- removing a required request header, query parameter, or path parameter from
  an existing operation;
- removing a required property from a request body or response schema;
- changing a property type (e.g. string → number, object → primitive);
- making an optional property required;
- adding a new required property to a request body schema;
- removing a documented response status from an existing operation.

Allowed, non-breaking changes include:

- adding a new optional request property;
- adding a new optional response property;
- adding a new path (new endpoint);
- adding a new response status (e.g. documenting a retryable 429 on a route
  that previously only returned 200/400/401);
- adding examples or descriptions.

## Models live in `components.schemas`

Every request body and every response body of the document is a `$ref` into
`components.schemas`; an operation never carries an inline object, and no
`$ref` names a component that does not exist.

A model takes its name from the `@bkdash/contracts` export it came from:
`orderSnapshotSchema` → `OrderSnapshot`, `orderGetResponseSchema` →
`OrderGetResponse`, `financeExchangeRateSetMessageSchema` (masked by the route)
→ `FinanceExchangeRateSetMessageRequest`. A schema that is nested inside a
response — the order snapshot inside `OrderGetResponse`, the line inside the
snapshot — is replaced by a `$ref` to the same export's component, so the
client gets ONE `OrderSnapshot` instead of a copy per response that embeds it.
What keeps a per-operation name (`<operationId>_request`/`_response`, 52 of
156 today) is a schema a controller defines locally, not a contract export:
`ConfigController_get_response` is the gateway's own composition.

The gates are in `apps/gateway/test/openapi.generate.e2e-spec.ts`: a document
with one inline body, or one `$ref` to a missing component, fails generation.
Today: **156** components, **0** inline bodies, **0** dangling refs.

The `Contract check` job enforces this automatically for the fields it can
detect statically (see `.github/workflows/contract-check.yml` and
`scripts/contract-diff.mjs`). For anything beyond that — for example a subtle
change in enum semantics — the change must be reviewed manually before merge
against this list.

## Versioning and deprecation policy

`docs/openapi/openapi.json` describes the `/v1` contract, version `1.0.0` in
the document `info.version`. This is the **contract version**, not the
application release version. The rule is:

- Within `/v1`, changes follow the breaking-change rules above. Non-breaking
  additions are allowed. Breaking changes within `/v1` are not released; they
  require a new major contract version and a migration plan for the client.
- A new major contract version (`/v2`, `/v3`, …) is introduced only when a
  breaking change is unavoidable. The old version remains served and documented
  until the client migration is complete.
- Deprecation of a path, endpoint, or field is announced by:
  1. adding a `deprecated: true` marker to the operation/schema in
     `docs/openapi/openapi.json`;
  2. documenting the replacement in this file and in the release notes;
  3. keeping the deprecated surface available for a stated period (minimum one
     release cycle, or a documented date), after which it may be removed only
     in a new major contract version.
- Removing a field, path, or status without a deprecation cycle is a breaking
  change and is not allowed inside `/v1`.

The client (Flutter) should be generated from `docs/openapi/openapi.json` and
should treat `deprecated` markers as a warning that the generated surface will
be removed in a future major version.

## Generating the Dart client

The `/v1` contract in `docs/openapi/openapi.json` can be used to generate a Dart client for the Flutter app.

### Recommended approach

Use `openapi-generator-cli` (the official OpenAPI Generator maintained by the OpenAPI Initiative):

```bash
# Install the generator (once)
npm install -g @openapitools/openapi-generator-cli

# Generate the Dart client
openapi-generator-cli generate \
  -i docs/openapi/openapi.json \
  -g dart-dio \
  -o client/generated/ \
  --additional-properties=pubName=bkdash_api,pubVersion=1.0.0
```

### Generated client structure

The generator creates:
- `lib/` — Dart API classes, models, and serialization
- `pubspec.yaml` — Flutter package dependencies
- `README.md` — Usage documentation

### Integration into Flutter

1. Add the generated package to your Flutter app's `pubspec.yaml`:
   ```yaml
   dependencies:
     bkdash_api:
       path: ../client/generated/
   ```

2. Run `flutter pub get` to install dependencies.

3. Use the generated API:
   ```dart
   import 'package:bkdash_api/api.dart';

   final api = DefaultApi(
     basePathOverride: 'https://api.example.com/v1',
   );

   // Login
   final otpRequest = OtpRequest(email: 'user@example.com');
   await api.requestOtp(otpRequest);

   final otpVerify = OtpVerify(email: 'user@example.com', code: '123456');
   final response = await api.verifyOtp(otpVerify);
   final accessToken = response.data?.accessToken;

   // Authenticated request
   final apiWithAuth = DefaultApi(
     basePathOverride: 'https://api.example.com/v1',
     apiClient: ApiClient(
       basePath: 'https://api.example.com/v1',
       authentication: HttpBearerAuth()..accessToken = accessToken,
     ),
   );
   ```

### Verification

After generating the client:
```bash
cd client/generated/
flutter pub get
flutter analyze
```

If `flutter analyze` passes with no errors, the generated client is valid Dart.

### Breaking changes and regeneration

When `docs/openapi/openapi.json` changes:
1. The `Contract check` CI workflow runs and fails if the change is breaking (see `.github/workflows/contract-check.yml` and `scripts/contract-diff.mjs`).
2. If the change is non-breaking, regenerate the client and test: does the Flutter app still build? Do existing API calls still work?
3. If the change is breaking (removed required field, removed path), the Flutter app must be updated to handle the change before the backend is deployed.

The client regeneration is part of the mobile release cycle, not the backend CI pipeline. The backend freezes the contract; the mobile team regenerates when they adopt the changes.

### Alternatives

- **openapi-generator** (community-maintained): Use the Docker image (`openapitools/openapi-generator-cli`) instead of npm. Same interface, same output.
- **Hand-written client**: Not recommended. The contract changes with every service milestone; manual maintenance will drift.
- **chopper** or **retrofit** with hand-written annotations: Requires maintaining Dart annotations in sync with `openapi.json`. The generator is simpler.

## Update workflow

`docs/openapi/openapi.json` is generated, not hand-written:

```bash
npm run openapi:generate   # boots the gateway in-process, writes the contract
npm run openapi:check      # regenerate, then fail if the file changed
```

- Models are derived, never typed twice. For every operation the generator
  reads the handler's `@Body(new ZodValidationPipe(<schema>))` and the contract
  schema it validates the service reply with. The request model is therefore
  exactly what the pipe parses (including `.omit({ actor: true })` masks and
  `.partial()` update bodies), and the response model is the reply schema minus
  the `ok` discriminant. At the time of writing: **154 operations, 154 response
  models, 67 documented request bodies**.
- The request-body scanner resolves a contract export or a module-level `const`
  declared in the controller file that uses it. A body schema kept in a shared
  schema file is not discovered and the operation loses its documented request
  body, so keep body schemas in their controller; query schemas can stay in a
  shared file.
- A body declared locally as `z.object({...})` has no contract export to
  derive; attach `@ApiBody({ schema: zodBodySchema(<that schema>) })` and the
  model is exact. An inline `z.object({...})` passed straight to the pipe is
  not discovered either; the five existing routes with that shape keep their
  historical contract (no documented request body) and must not be changed
  without a contract review.
- A handler that reshapes the reply (renames or drops fields, joins another
  service) is *not* `schema minus ok`; attach
  `@ApiResponse({ status, schema: zodBodySchema(<composed schema>) })`. The
  generator reports every route it had to skip, so a gap is visible in the
  generation log rather than silently missing.
- A bare `{ type: 'object' }` produces an untyped Dart model; the spec guard
  fails on it.
- `x-permission`, `x-roles`, `servers` and the standard error responses are
  added by the generator, not by hand: `x-permission`/`x-roles` come from the
  gateway's decorators (a static scan of the controllers), the rest from
  `applyContractConventions` in `apps/gateway/src/gateway.setup.ts`.
- `docs/openapi/error-codes.json` is generated too (`npm run errors:generate`),
  from the error catalog.
- The PR that changes the contract must include the regenerated
  `docs/openapi/openapi.json` (and `error-codes.json` when a code changed); the
  `Contract check` job fails otherwise.
- The job then diffs the PR's contract against the base commit. A
  non-breaking change passes; a breaking one must be reworked within `/v1`,
  or promoted to a new major contract version with a migration plan.
- On merge, the frozen contract in `docs/openapi/openapi.json` is the new
  state of `/v1`.
