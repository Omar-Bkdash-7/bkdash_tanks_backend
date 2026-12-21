# P0 — mobile-readiness gate audit: verification record

Date: 2026-12-04. Backend `main` at `ea7044f`, the squash merge of PR
[#47](https://github.com/Omar-Bkdash-7/bkdash_tanks_backend/pull/47)
(`feat(p0): complete the mobile-readiness gates`). The gate definitions are
the platform plan's `docs/platform/docs/tasks/p0.md` (P0.1–P0.9).

The plan's first line says P0 work happens in the **backend repository** and
follows its conventions, verification record included. The frontend
`verification/` folder holds the P1/P2 records; this record stays next to the
backend code, commands and PRs it cites. P0.8's record follows the same rule.

This record began as the pre-#47 audit. The verdict table and the
[Post-#47 update](#post-47-update) describe `main`; the per-gate detail below
is retained as the audit of the gaps that #47 closed, so it still says what was
missing before the merge. Read the verdict table first, then the update.

## Verdict

| gate | status | short reason |
| --- | --- | --- |
| P0.1 — generated, enforced OpenAPI | **partial** | 153 operations and 154 named components; every request body and success response is a `$ref`, and the generator rejects unnamed bodies. `Idempotency-Key` covers 78 of 84 mutations with 6 reasoned exemptions; `servers` is one localhost origin. Redocly reports 0 errors and 1 warning (the localhost `servers` entry); no unused health components remain. |
| P0.2 — stable localisable errors | **done** | 150 catalogued codes, validation issues carry `{path, code, message}`, the enumeration test walks every contract reason, and the three `invalid` fallbacks are closed. The 409-vs-422 classification is an open product decision, not an uncatalogued code. |
| P0.3 — exchange-rate routes | **done** (2026-12-05 evidence pass) | server-side FX pricing (ADR-087), `/current` alias and keyset `/history`. The history now has an HTTP e2e, a Postgres integration spec and `EXPLAIN` evidence with the `(effective_at DESC, id DESC)` index, and the route's `limit` works over HTTP (it answered 400 before). The one remaining deviation is a product decision: sales readers still need `finance:read`. |
| P0.4 — config and version endpoint | **done as scoped** | strong ETag/304, config-owned money and pagination scales, and `auth.otpResendIntervalSeconds` published and consumed by mobile. Fields with no consumer are deliberately deferred. |
| P0.5 — customer order hardening | **done** | privileged order fields are refused with `422 forbidden_field`, `/me` carries `provisioning`, and the per-state `/me/*` matrix is published and tested. |
| P0.6 — read models | **implemented, evidence gaps** | expenses, transfers, customer exposure and receivables aging are in the contract; expenses/transfers have e2e, exposure/aging do not, and no `EXPLAIN` was recorded. The optional `/me` invoice/payment history was not added. |
| P0.7 — push channel | **done** (2026-12-20, task 1.11) | `POST /v1/devices`, `DELETE /v1/devices/{id}`, notification `devices` registry, Firebase Admin sender (conditional on credentials), fake-provider tests and no-PII payload guard. See `p0.7-verification.md`. |
| P0.8 — customer account deletion | **done** | `DELETE /v1/me`, anonymisation, full session revocation, ledger retention and both refusals are covered by unit, integration and e2e tests, all green in #47. |
| P0.9 — staging for mobile | **partial — code exists, acceptance missing** | staging overlay, host/TLS replacements, render gate, smoke script and runbook exist. No nightly reset, no seeded role accounts or demo data, the smoke does not cover every role/state or `/v1/auth/me`, CI still accepts the default `staging.example.invalid` host, and nothing has run against a real stage. |

P0.2, P0.4, P0.5, P0.7 and P0.8 are done. P0.3 and P0.6 are implemented but
need the listed evidence before they can be called fully verified. P0.1 and
P0.9 remain open.

## Post-#47 update

PR #47 merged the P0.1–P0.6, P0.8 and P0.9 work into one branch. All 14 CI
checks were green at merge, including `Deploy on kind`, the three integration
shards, the boot e2e, contract freshness, CodeQL, gitleaks and Trivy. The
squash commit is `ea7044f`.

| item | after #47 |
| --- | --- |
| contract | 153 operations, 116 paths, 154 named components, 0 inline request bodies, 0 inline success responses, 0 dangling `$ref`s (snapshot regenerated 2026-12-20, task 1.11) |
| errors | 150 codes in `error-codes.json`; the docs table has the same 150 |
| idempotency | 78 of 84 mutations document `Idempotency-Key`; 6 reasoned exemptions |
| lint | Redocly 0 errors / 1 warning: only the localhost `servers` entry; no unused health components remain |
| config | `auth.otpResendIntervalSeconds` is published; mobile PR #23 consumes it |
| customer orders | `422 forbidden_field` for every server-owned field; `/me` provisioning; per-state matrix tested |
| deletion | `DELETE /v1/me` with anonymisation, revocation, ledger retention and both refusals; e2e green |
| staging | 4,594-line render with 0 Secrets, 0 TLS placeholders, 89 namespace assignments and 15 inherited CronJobs; no staging reset |

The remaining P0.1 work is bounded: fill `servers` when a real host exists.
`Idempotency-Key` now covers every non-exempt mutation (78 of 84, with 6
reasoned exemptions), and the unused health components are pruned.
The remaining P0.9 work is the nightly reset, role/demo seeding, extended
smoke and a real staging walk; the last item needs owner-supplied hostname,
TLS issuer, secrets, mailbox and image digests.

## Pre-#47 audit detail (historical)

The sections below were written against `main` before PR #47. They describe
the gaps that motivated the consolidated branch and are kept as the audit
trail; the verdict table and the post-#47 update above are authoritative for
the current code. Where a section says a route or field is missing, check the
update first — most of them now exist.

## P0.1 — generated, enforced OpenAPI contract

### What holds

- `npm run openapi:generate` passes. The generated document has **110 paths
  and 144 operations**; the generator refuses an operation without a response
  model, a request body without a model, or an operation without
  `x-permission` / the 400/429/500/503 envelope. It wrote 65 request bodies
  and reported 0 skipped (the M7.9 record has the same counts:
  `docs/tasks/verification/m7.9-verification.md`).
- A direct audit of `docs/openapi/openapi.json` found **0 bare-object request
  bodies** and **0 success responses without a schema**. Every operation
  carries `x-permission`; the shared `ErrorEnvelope` component exists. The
  bodies are inline, not named components (see below).
- The contract is git-tracked at `docs/openapi/openapi.json`, and
  `.github/workflows/contract-check.yml` runs both the freshness gate and the
  compatibility gate. `scripts/contract-diff.mjs` is ESM, uses
  `node:fs/promises`, and resolves `$ref`s against each side's own document.
- **The compatibility gate bites.** Removing one required response property
  from a temporary copy made
  `node scripts/contract-diff.mjs --base base.json --head head.json` exit
  **2** with a list of `required property removed` drifts. The workflow's
  trigger paths include the contract, the error catalog and the gateway
  sources.
- Money and quantity fields are decimal strings with `pattern`s (for example
  `^\d{1,16}(\.\d{1,2})?$`); `docs/api/openapi.md` no longer describes
  integer minor units.
- The gateway has 145 controller route methods; the contract has 144
  operations. The difference is `AppController_identity` (`GET /v1`), the
  service-identity canary that is deliberately outside the `/v1/*` client
  surface.

### What does not hold

- **Only one model is a named component.** `components.schemas` contains
  exactly `ErrorEnvelope`; every other request and response body is inline
  under its path. The frontend's P2.1 is explicitly blocked on named schemas
  (`docs/platform/docs/tasks/p2.md`), because generating a client from inline
  bodies yields one anonymous class per endpoint. This is a P0.1 follow-up,
  not a cosmetic one: P2.1 cannot start until the DTOs have stable names.
- **The document does not pass an OpenAPI linter.** On 2026-12-04,
  `npx @redocly/cli@2.87.0 lint docs/openapi/openapi.json` reported
  **32 errors**:
  - 29 × `security-defined: There is no 'bearer' security scheme defined`.
    Six `@ApiBearerAuth()` decorators in `reports.controller.ts`,
    `production-reports.controller.ts` and `production.controller.ts` default
    to the scheme name `bearer`, while the document defines
    `authAccessToken`. The operations therefore publish a security
    requirement the document cannot resolve.
  - 3 × `operation-summary` on `GET /v1/fuel-usage/{usageId}`,
    `POST /v1/production-runs/{runId}/cancel` and
    `POST /v1/production-runs/{runId}/start`.
  - Warnings (10) include the localhost `servers` URL, no `license`, and
    response examples that do not match their schema (the `GET
    /v1/stock/balances` example omits `lastMovementAt`).
- **`Idempotency-Key` is not on every state transition.** It is documented on
  13 operations, all in sales/finance (orders, invoices, payments, returns,
  supplier payments, `/me` orders). The other 68 mutating operations — among
  them production runs, purchase invoices, stock adjustments, payroll,
  customers, suppliers, expenses, transfers and exchange rates — neither
  document the header nor wire it in the controller. The P0.1 bullet says
  "on state transitions", not "on the sales money documents".
- **`servers` is one generation-time origin**, not a per-environment list.
  `GATEWAY_PUBLIC_URL` replaces the localhost default when the document is
  generated; the committed file has one `http://localhost:3000` entry.
- The generator's route-count assertion is `operationCount > 100`, not
  "equals the gateway route count". The count was verified separately for
  this audit, but it is not a gate that will catch a new undocumented route
  on its own.

## P0.2 — stable, localisable error codes

### What holds

- `libs/common/src/errors/error-catalog.ts` is the table of record; the
  generated `docs/openapi/error-codes.json` carries **95 codes** with
  `status`, `en` and `ar`.
- `npx vitest run libs/common/src/errors` passes (2 tests). The catalog spec
  checks every code has a real status and both messages, and that the table in
  `docs/api/openapi.md` is exactly the catalog — no undocumented code, no
  unhandled documented code, no status mismatch.
- Every unhandled error flows through `AllExceptionsFilter` and gets the
  `{ code, message, details, correlationId }` envelope; the correlation
  middleware also sets `x-correlation-id` on the response. The OpenAPI
  `ErrorEnvelope` component has examples.
- `npm run errors:generate` passes and the contract-check workflow fails when
  `error-codes.json` is stale.

### What does not hold

- **No test enumerates the refusal reasons.** The catalog spec only compares
  the catalog with the doc table. The contracts contain 83 `reason: z.enum([…])`
  declarations, and the gateway forwards `response.reason` from those RPC
  replies into `throwRefusal`; a reason added to a contract but forgotten in
  the catalog is not caught by any test today.
- **Validation issues do not carry a code.** `ZodValidationPipe` emits
  `{ path, message }`; P0.2 asks for `path` + `code` per field (and the docs
  currently document `{ path, message }`). The HTTP status and the source
  code (`body_validation`, …) are correct; only the per-field discriminator is
  missing.
- **Three production routes use an uncatalogued fallback.**
  `equipment create`, `bom create` and `fuel create` call
  `throwRefusal(response.reason ?? 'invalid')`. `invalid` is not in the
  catalog, so an undefined reason would reach the client as a 422 with a code
  the app cannot translate. The typed contract replies always carry a reason,
  so this is a defensive fallback, but it is exactly the kind of hole the
  gate's enumeration test is meant to close.

## P0.3 — exchange-rate routes

`apps/gateway/src/finance/exchange-rates.controller.ts` exposes exactly two
operations:

- `GET /v1/exchange-rates` — the current official rate per currency
  (`finance:read`);
- `POST /v1/exchange-rates` — a new row (`rates:write`, effective date, note).

The deviation warning exists, but it is the `X-Rate-Deviation-Warning`
response header set by `RateDeviationInterceptor` on money documents that
carry `currency` + `fxRate` (orders, invoices, payments), not on these
routes.

There is no `GET /v1/exchange-rates/current` and no paged history. The
customer question is still open: a signed-in customer holds no `finance:read`,
so the app cannot read the official rate to fill `fxRate` for a non-base
currency order. The current `/me/orders` body still accepts a client-supplied
`fxRate` (see P0.5), which is the workaround the task warns about rather than a
settled answer.

## P0.4 — app configuration and version endpoint

`GET /v1/config` is public and returns `apiVersion`, `contractVersion`,
`baseCurrency`, `secondaryCurrency`, `currencies[2]`, `factoryTimezone`,
`money{amountDecimals, priceDecimals, quantityDecimals}`,
`pagination{defaultLimit, maxLimit}`, `auth{accessTokenTtlSeconds}` and the
order state matrix (`orderStates`). The currency pair, time zone and access
token lifetime come from configuration; the money scales and pagination limits
are literals in the controller (they match the contract, but the gate says
"values come from configuration, never hard-coded").

The target shape in the gate is not there yet:

- no `ETag` / `304`;
- no `serverTime`;
- no `otp{length, resendCooldownSeconds, ttlSeconds}` (the auth service reads
  `AUTH_OTP_*`, but the gateway does not expose them);
- no `minAppVersion{customer, staff}` / `latestAppVersion`;
- no `featureFlags`;
- no `support{phone, email}`;
- no per-currency `currencyDecimals` (the document has `currencies` but not
  the decimals map).

There is also no ETag/304 test. The task says to decide which fields have a
consumer before adding them; the audit records the gap, not a reason to add
all of them blindly.

## P0.5 — customer order hardening and account-state clarity

### What holds

- `GET /v1/me` returns `{ user, customer | null }`; `customer` is `null` for
  a signed-in user with no sales record, and the scoped routes answer `404`
  (covered by `apps/gateway/test/sales-routes.e2e-spec.ts`).
- A manual line `unitPrice` on `/me/orders` is refused with `403` unless the
  caller holds `sales:override-price`; the e2e sends `unitPrice: '1'` and
  expects `403`.
- The order state matrix is published in `GET /v1/config` (`orderStates`), so
  the app can render customer/staff actions per status.

### What does not hold

- **`provisioning` is missing.** The response is `{ user, customer }`, with no
  `PENDING | READY` field. The app has to infer readiness from `customer ===
  null`, which does not distinguish "not provisioned" from "provisioning in
  progress".
- **The per-state `/me/*` matrix is missing.** The docs describe the order
  state matrix, but not which `/me/*` calls succeed and which refusal code
  they return for `PENDING_APPROVAL`, `ACTIVE` and `BLOCKED` customers.
- **The privileged order fields are not ignored.** `createOrderBodySchema`
  omits only `actor`, `source`, `customerId` and `idempotencyKey`. It still
  accepts `fxRate`, `orderDate`, `discountAmount`, `taxAmount`,
  `deliveryFee` and `internalNote`, and `apps/sales/src/orders/order.service.ts`
  writes those values into the order (`orderDate`, `deliveryFee`,
  `discountAmount`, `taxAmount`, `internalNote`; `fxRate` feeds `totalBase`).
  A CUSTOMER_APP caller can therefore set their own discount, tax, delivery
  fee, internal note and order date, and can choose the conversion rate. Only
  the line `unitPrice` path is guarded. This is the highest-risk gap in the
  audit.

## P0.6 — read models the apps need

`GET /v1/items` accepts the `barcode` filter, so the one bullet already
recorded as done still holds. The rest is absent:

- `GET /v1/expenses` — the controller has create + `GET :expenseId` only;
- `GET /v1/transfers` — create + `GET :transferId` only;
- `GET /v1/customers/:id/exposure` — the dashboard computes exposure through
  an internal sales RPC, but there is no public customer route;
- `GET /v1/reports/receivables-aging` — `reports.controller.ts` has
  profit-loss, cash-flow, expenses and tank-cost only;
- `GET /v1/me/invoices` and `GET /v1/me/payments` — no such routes.

The consequence in the task still stands: the finance screens must wait for
the lists, and the customer app has no invoice/payment history.

## P0.7 — push notification channel

Implemented in task 1.11 (2026-12-20); evidence is in
[`p0.7-verification.md`](p0.7-verification.md). The pre-#47 audit below records
the gap this work closed.

## P0.8 — customer account deletion

Merged in PR [#47](https://github.com/Omar-Bkdash-7/bkdash_tanks_backend/pull/47)
as `ea7044f`; the earlier standalone PR #45 was superseded. The full evidence
is `docs/tasks/verification/p0.8-verification.md`; the summary:

- `DELETE /v1/me` runs the sales eligibility check first, then the auth
  erasure; the response is `200 { ok: true }`.
- A non-zero ledger sum in any currency is `409 balance_not_zero`; an order in
  `DRAFT`, `REQUESTED`, `CONFIRMED` or `PARTIALLY_INVOICED` is
  `409 open_orders`; STAFF/ADMIN self-deletion is `403 account_not_deletable`;
  an unknown user stays `404`.
- Auth anonymises the user in place, revokes every session, scrubs the
  refresh-token IP/user-agent/device fields and the historical audit emails,
  writes an `ACCOUNT_DELETED` audit row and publishes `auth.user.deleted.v1` in
  one transaction. Sales anonymises the customer master row from the event;
  the ledger, orders, invoices, payments, returns and document snapshots are
  untouched.
- Tests: 620 unit tests pass (1 skipped); the sales integration spec has 5
  tests on real Postgres; the gateway e2e has 6 tests against real auth +
  sales + Postgres ×2 + RabbitMQ + Redis, including both refusals, the
  no-customer case and the STAFF 403.
- CI on the PR: lint/typecheck, unit, the three integration shards, build,
  contract freshness, CodeQL, npm audit, boot smoke and kustomize pass.
  Gitleaks flagged the synthetic e2e OTP pepper and was fixed by allowlisting
  that fixture (`63b8fbb`). Trivy flagged the `tar` bundled with npm in the
  runtime base; `c06fdf6` removes the unused npm/npx/corepack CLI from the
  runtime stage and the Trivy job now passes. The deploy smoke was still
  running when this record was written; the earlier commit had passed it.

## P0.9 — staging environment for mobile

The overlay exists: `deploy/k8s/overlays/staging` renders over the same base
with namespace `bkdash-staging`, one replica per service, no HPAs/PDBs, no
Secrets and `host.yaml` as the single place the hostname and TLS issuer live.
`patches/tls.yaml` plus the replacements push the host into the Certificate and
the redirect route. CI renders the overlay, rejects a Secret or an unreplaced
TLS placeholder, asserts the host reached both users and runs `kubeconform`.
`scripts/smoke-staging.sh` walks `/health`, `/v1/config`, ADMIN, STAFF (403 on
`/v1/users`), CUSTOMER (`/v1/me`, catalog, order, cancel), a foreign-order 404
and disposable-customer deletion. `docs/runbooks/staging.md` covers deploy,
reset, OTP retrieval, seeding, secret rotation, rollback and limitations.

The gate is **not** satisfied yet:

- no nightly reset CronJob; the runbook's reset is manual, and the render's 15
  CronJobs are all inherited from the base (retention, backups and monitors);
- only ADMIN is seeded automatically; the sales, warehouse, production,
  HR/payroll and finance STAFF permission sets and the pending/active/blocked
  customers are manual;
- no go-live/demo dataset is wired into the seed procedure;
- the smoke does not log in every role, does not call `GET /v1/auth/me` per
  account, and does not exercise the pending/active/blocked matrix;
- CI rejects `placeholder.bkdash.invalid` but still accepts the default
  `staging.example.invalid` host, so an unset hostname renders green;
- nothing has been deployed or walked against a real stage, and deterministic
  OTP through the staging mailbox has not been exercised.

Every task that says "verify against staging" remains blocked until those
items exist and the owner supplies the hostname, TLS issuer, the three Secrets
(`bkdash-db` 25 keys, `bkdash-infra` 4 keys, `bkdash-auth` 7 keys), a
Mailpit-compatible mailbox and image digests.

## Commands run for this audit

| command | result |
| --- | --- |
| `npm run typecheck` | pass, exit 0 |
| `npm run lint` | pass, 0 errors |
| `npm test` | 81 files passed / 1 skipped; 609 tests passed / 1 skipped (the P0.8 branch adds one file and 11 tests: 620/1) |
| `npm run openapi:generate` | pass; 144 operations, 65 request bodies, 0 skipped at audit time |
| `npm run errors:generate` | pass; 95 codes written at audit time |
| `npx vitest run libs/common/src/errors` | pass, 2 tests |
| `node scripts/openapi-route-schemas.mjs` | 145 routes, 131 mapped, 14 skipped (the skipped set is route-model derivation, not contract operations) |
| `npx @redocly/cli@2.87.0 lint docs/openapi/openapi.json` | **fail**, 32 errors at audit time |

Post-#47 re-run on `main` @ `ea7044f`:

| command | result |
| --- | --- |
| `npm run openapi:check` | pass, 1 test |
| `npm run errors:check` | pass, 1 test |
| contract count (current snapshot) | 116 paths, 153 operations, 84 mutations, 78 with `Idempotency-Key` (6 exemptions), 154 schemas, 0 dangling `$ref`s |
| `npx @redocly/cli@2.87.0 lint docs/openapi/openapi.json` | 0 errors, 1 warning (localhost `servers`); no unused health components |
| error catalogue vs docs table | 150 codes on both sides, no missing or extra row |
| `kubectl kustomize deploy/k8s/overlays/staging` | 4,594 lines, 0 Secrets, 0 TLS placeholders, 89 `bkdash-staging` namespace assignments, 15 inherited CronJobs |
| `bash -n scripts/smoke-staging.sh` | pass |
| PR #47 checks | 14/14 green, including `Deploy on kind`, integration ×3, boot e2e, CodeQL, gitleaks and Trivy |

The unit, contract and lint gates ran on the Linux side of the WSL host
(Node 24.21.0). The container-backed P0.8 suites ran through the Windows Node
against Docker Desktop because this WSL distro's Docker socket was not
accepting connections; the same source and commands were used.

## Not checked

- **No mobile client was run against these routes.** The audit checks the
  backend contract, tests and generated documents; Flutter rendering, offline
  behaviour and client-side error handling are outside it.
- **Nothing was verified against a deployed staging origin**, because the
  owner has not supplied a real hostname, TLS issuer, Secrets, mailbox or image
  digests. The overlay was rendered and inspected, not deployed.
- **Real push delivery (P0.7) was not exercised** (no Firebase credentials or
  device here); the provider seam was tested with a fake sender. Device
  registration/removal routes and push event routing have automated tests.
- **Load, latency and rate-limit behaviour were not re-measured**; the M7
  verification records remain the evidence for those.
- **Arabic error copy was checked for presence, not for translation quality.**
- **The P0.3 history route and the P0.6 exposure/aging routes have no e2e**;
  the record says so instead of implying otherwise.
- **No `EXPLAIN`/index measurement** exists for the new read models.

## Next work this audit points at

1. P0.1: fill `servers` once a real host exists. The rest of P0.1 (named
   schemas, generator gate, lint errors, idempotency coverage with documented
   exemptions, pruned unused components) is done.
2. P0.3: add an e2e for `/exchange-rates/history` (paging, bounds, future-dated
   rows) and settle the sales-reader `finance:read` deviation with the owner.
3. P0.6: add e2e for customer exposure and receivables aging, then record
   `EXPLAIN (ANALYZE, BUFFERS)` plans and any missing index.
4. P0.9: nightly reset with last-run visibility and an alert; idempotent
   role/demo seeding; deterministic OTP through the staging mailbox; extend the
   smoke to every role/state and `/v1/auth/me`; reject the default host in CI;
   then deploy and walk a real stage.
5. P0.7 is implemented (task 1.11); mobile client registration remains a
   frontend follow-up.
