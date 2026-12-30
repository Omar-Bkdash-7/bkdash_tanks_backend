# Architecture Decision Records (ADR)

This directory contains all architectural decisions made during the development of bkdash. Each ADR captures the context that led to a decision, the decision itself, and its consequences — good and bad.

## Purpose

ADRs are the institutional memory of the project. When you ask "why did we choose Vitest over Jest?" or "why is the outbox pattern used everywhere?" the answer is here, not in someone's memory or a Slack thread that disappeared.

## Format

Every ADR follows the template in `000-template.md`:
- **Context**: The situation, the problem, the constraints.
- **Decision**: What we chose to do.
- **Consequences**: What this decision enables, what it costs, what it makes harder.

## Naming Convention

ADRs are numbered sequentially (`NNN-title.md`) in the order they were written. The number is permanent; superseded decisions keep their number and are marked `Status: Superseded by ADR-XXX`.

To add a new ADR:
1. Copy `000-template.md` to `NNN-title.md` where `NNN` is the next available number.
2. Fill in Context, Decision, and Consequences.
3. Link it in this index under the appropriate group.
4. Reference related ADRs explicitly (e.g., "builds on ADR-004").

## Index by Milestone

### M0: Foundation (ADR 001–008)

The runtime, build, database, messaging, and shared abstractions.

| ADR | Title | Summary |
|-----|-------|---------|
| 001 | ESM + Vitest + Rspack | Switched from CommonJS+Jest+webpack to ESM+Vitest+Rspack for speed and ESM-native ecosystem alignment |
| 002 | Prisma 7 Per-Service Pattern | Each service owns its schema; common tables (users, units, documents, enums) synced via script; nextDocNo for sequential numbers |
| 003 | libs/common and libs/testing | Runtime contracts (exceptions, DTOs, pagination) and testing utilities shared across all services |
| 004 | Transactional Outbox | Events published through outbox table (Prisma transaction), consumed idempotently via processed_messages; RabbitMQ ≥4.3 stream policy |
| 005 | libs/money | Money/Quantity over decimal.js; document arithmetic (line total = qty × price, invoice total = sum of lines); always string in JSON/events |
| 006 | libs/idempotency | HTTP idempotency via Idempotency-Key header and shared idempotency_keys table; 409 key_conflict on body mismatch |
| 007 | Service scaffolding | gen:service script creates apps/name with Prisma, Dockerfile, k8s base; one Dockerfile per service (multi-stage, distroless) |
| 008 | CI workflow | Pull-request CI runs lint, typecheck, unit tests, build, integration (sharded), e2e, kustomize, contract-check in parallel |

### M1: Auth, Gateway, Infrastructure (ADR 009–020)

Identity, OTP login, JWT, rate limiting, session management, and local/cluster deployment.

| ADR | Title | Summary |
|-----|-------|---------|
| 009 | Auth schema and bootstrap | Permission catalog as enum; bootstrap seed creates ADMIN user; phone is mandatory E.164 and unique |
| 010 | OTP service | Redis-backed OTP (6 digits, 10min TTL); HMAC-hashed, never stored or logged in plain; anti-brute-force damper (5 attempts → 61s lockout) |
| 011 | Notification service | Ephemeral email OTP command (no DB event); delivery ledger for audit; redaction discipline (OTP never in logs) |
| 012 | Auth OTP RPC | Anti-enumeration (request always 202, verify reveals existence); RS256 access token (15min) + refresh token (30d opaque) |
| 013 | Registration and session rotation | Refresh-token rotation on every refresh; reuse detection (possible compromise → revoke family); logout revokes session |
| 014 | User and permission management | ADMIN creates users, assigns permissions; actor re-verification on critical actions; atomic suspension (user + all sessions) |
| 015 | Gateway skeleton | Local JWT verification (no DB round trip per request); three global guards (auth, rate-limit, session revocation); no business data in gateway DB |
| 016 | Rate limiting and revocation | Shared Redis store (all gateway replicas); per-identity auth damper; per-route budget; revoked sessions checked in Redis set |
| 017 | Gateway identity routes | HTTP routes translate auth RPC; two failure vocabularies (auth service reason codes → HTTP status + reason) |
| 018 | Compose apps profile | docker-compose with `apps` profile runs all services; one-shot migration jobs; curl smoke walk (no Testcontainers in Compose verification) |
| 019 | Kubernetes supporting infrastructure | kind cluster; Postgres StatefulSet with volume; RabbitMQ, Redis, Mailpit as platform services |
| 020 | Gateway API deployment | Envoy Gateway + HTTPRoute; TLS termination; path-based routing (/v1 → gateway service) |

### M2: Inventory and Procurement (ADR 021–035)

Items, categories, stock, suppliers, purchase invoices, weighted average cost.

| ADR | Title | Summary |
|-----|-------|---------|
| 021 | Inventory schema | Items (sku, type, unit, category); stock_movements append-only ledger; weighted average cost recomputed on every inflow |
| 022 | Stock adjustments | OPENING/PHYSICAL_COUNT documents; DRAFT → CONFIRMED state; negative stock allowed only if item.allowNegative is true |
| 023 | Procurement schema | Suppliers (code, name, contact, payment terms); purchase invoices (currency, fxRate, totalBase at creation); supplier ledger per currency |
| 024 | Purchase invoice state machine | DRAFT → CONFIRMED → PAID; confirmed invoices are immutable (cancel via reversing entry, not edit) |
| 025 | Weighted average cost calculation | Stock in = recompute avgCost as (old value + new value) / (old qty + new qty); stock out uses current avgCost |
| 026 | Purchase invoice confirmation | Confirmation creates supplier ledger entry + stock inflow + outbox event; idempotent via processed_messages |
| 027 | Supplier payment allocation | Payment (tender currency + settle currency); allocations to invoices use settle amount; balance per currency |
| 028 | Procurement reports | Statement (ledger entries per supplier per currency); aging (unpaid invoices grouped by due date); totals in base currency for period reports |
| 029 | Inventory negative stock policy | RAW_MATERIAL: allowNegative true (factory orders more); FINISHED_GOOD: false (can't sell what doesn't exist) |
| 030 | Stock transfer documents | Transfer between locations (deferred to v2; v1 has one location); no locationId in schema |
| 031 | Purchase return | Return to supplier reduces stock and supplier payable; return reason required; partial return allowed |
| 032 | Item category hierarchy | Flat categories (no tree); sortOrder for display; category.name is unique; items reference category by ID |
| 033 | Unit of measure | Seeded units (KG, TON, L, PCS); item.unit is immutable once item created; conversion factors deferred to v2 |
| 034 | Stock valuation report | On-hand qty × avgCost per item; total stock value in base currency; snapshot not ledger (read from balances) |
| 035 | Procurement invoice line snapshots | Line stores item sku, name, unit at invoice creation; item rename doesn't change old invoice display |

### M3: Production (ADR 036–044)

Equipment, BOM, production runs, costing, fuel usage.

| ADR | Title | Summary |
|-----|-------|---------|
| 036 | Equipment registry | Equipment (code, name, type, status); no depreciation in v1 (accounting only); maintenance log deferred |
| 037 | BOM (Bill of Materials) | Input items + quantities, output item + expected yield; versioned (bom.version); active BOM per output item |
| 038 | Production run state machine | PLANNED → IN_PROGRESS → COMPLETED → CLOSED; actual consumption and yield recorded at completion |
| 039 | Production costing | Cost of run = sum of consumed items' avgCost + fuel cost; output avgCost = run cost / actual yield |
| 040 | Fuel usage tracking | Fuel item (type=CONSUMABLE); fuel consumption recorded per run; allocated to output cost |
| 041 | Production waste | Waste = expected yield - actual yield; waste reason required if >10%; waste cost absorbed by outputs (no separate waste valuation) |
| 042 | Multi-output production | One run can produce multiple outputs (e.g., tank + scrap); cost allocated by weight or predefined ratio |
| 043 | Production reports | Run summary (inputs, outputs, yield%, cost per unit); period aggregation (total production, total cost, avg yield) |
| 044 | Production event topology | production.run.completed.v1 → inventory consumes inputs + creates outputs; production service does not touch stock directly |

### M4: Sales (ADR 045–054)

Customers, price lists, orders, invoices, payments, returns, credit management.

| ADR | Title | Summary |
|-----|-------|---------|
| 045 | Sales schema | Customers (code, type WHOLESALE/RETAIL/WALK_IN, payment terms, credit limit in base currency); customer ledger per currency |
| 046 | Price list | Price list (code, name, isDefault); prices per (priceList, item); customer references price list; price lookup: customer list → default list → no price (422) |
| 047 | Sales order | DRAFT → CONFIRMED → FULFILLED/CANCELLED; order reserves stock (inventory.order.confirmed.v1); invoice created from confirmed order or directly |
| 048 | Invoice state machine | DRAFT → CONFIRMING → CONFIRMED/FAILED; CONFIRMING is saga state (waiting for inventory.applied or rejected) |
| 049 | Invoice confirmation saga | Sales publishes sales.invoice.confirming.v1; inventory replies with applied (stock consumed, invoice → CONFIRMED) or rejected (invoice → FAILED, reason stored) |
| 050 | Credit limit check | Wholesale customers have creditLimitBase; exposure = unpaid invoices in base currency; confirm blocked if exposure + new invoice > limit (409 credit_limit_exceeded) |
| 051 | Payment allocation | Payment (tender side: currency, amount, fxRate, baseAmount; settle side: currency, amount); allocations to invoices (FIFO or manual); balance = sum of allocations |
| 052 | Sales return | Return against invoice (reduces customer debt + increases stock); partial return allowed; return cost = original invoice line cost (snapshot) |
| 053 | Customer statement | Ledger entries per customer per currency; opening balance (OPENING_BALANCE type), invoices (+), payments (-), returns (-); closing balance |
| 054 | Sales reports | Revenue (sum of confirmed invoice totals); returns (sum of return totals); net revenue = revenue - returns; aging (unpaid invoices by due date) |

### M5: HR and Finance (ADR 055–068)

Workers, attendance, wages, payroll, accounts, expenses, transfers, reports, dashboard.

| ADR | Title | Summary |
|-----|-------|---------|
| 055 | HR schema | Workers (code, name, role, hire date, status); no salary in schema (wages are adjustments per period) |
| 056 | Attendance tracking | Daily attendance (worker, date, hoursWorked, overtimeHours); no clock-in/out (factory records daily totals) |
| 057 | Wage adjustments | Wage (worker, period YYYY-MM, amount, currency, reason); payroll reads adjustments and attendance; period is immutable once payroll CONFIRMED |
| 058 | Payroll state machine | DRAFT → CONFIRMED; payroll creates money ledger entries (wage expense) + worker payments (reduce advances if any) |
| 059 | Worker advances | Advance (worker, amount, date); deducted from next payroll; balance per worker tracked in separate ledger |
| 060 | Finance schema | Accounts (code, name, type CASH/BANK, currency, balance); money_ledger_entries append-only; balance = sum of entries |
| 061 | Account opening balance | Opening balance + opening date at account creation; balance = openingBalance + sum of entries since openingDate |
| 062 | Expense categories and expenses | Expense category (code, name); expense (category, account, amount, date, description); must match account currency |
| 063 | Exchange rates and transfers | Exchange rates are historical facts (not live API); transfer (from account, to account, amount, rate, date); second amount derived from rate |
| 064 | Money ledger consumers | Finance events (account.transfer.v1, expense.recorded.v1) consumed by daily metrics; event is fact, rejection is alert (DLQ) |
| 065 | Daily metrics projection | Metrics projected from money ledger (not from projection table); rebuild = replay ledger from day 1 |
| 066 | Period reports | Revenue, COGS, gross profit, expenses (by category), net profit; period = businessDate range; base currency only |
| 067 | Dashboard composition | Live dashboard composes: today's revenue, pending orders, low stock items, unpaid invoices >30d; forgiving (one widget failure doesn't break page) |
| 068 | M5 cluster walk | Smoke walk covers: worker create, attendance, wage, payroll, account, expense, transfer, dashboard read; validates HR + finance HTTP surface on kind |

### M6: Platform Hardening (ADR 069–077)

Kustomize, graceful shutdown, autoscaling, backup, security, TLS, chaos drills, observability.

| ADR | Title | Summary |
|-----|-------|---------|
| 069 | Kustomize layout | base/ (shared manifests), overlays/dev/ (kind, debug), overlays/prod-like/ (resource limits, replicas, ingress); kubeconform validation in CI |
| 070 | Graceful shutdown and readiness | SIGTERM → drain connections → close DB/broker → exit 0 (max 30s); readiness probe (/health/ready) checks DB+broker reachable |
| 071 | HPA, PDB, resource budgets | HorizontalPodAutoscaler (CPU 70% → scale 2-10 replicas); PodDisruptionBudget (minAvailable 1); measured resource requests/limits per service |
| 072 | Maintenance CronJobs | Daily: clean old idempotency keys (>7d), processed messages (>30d), outbox done (>7d); retention policy in runbook |
| 073 | Backup and restore | pg_dump daily (CronJob → volume); restore tested in runbook; RTO 4 hours, RPO 24 hours documented |
| 074 | Network isolation and DB grants | NetworkPolicy (services → postgres, services → rabbitmq, gateway → public); Postgres grants per service (service DB only, no cross-service access) |
| 075 | HTTPS on Gateway and policies | TLS certificate (Secret), HTTPRoute upgrade HTTP→HTTPS; rate limit policy (100 req/min per IP); timeout 30s |
| 076 | Chaos drill invariants | Chaos drill (kill pod, partition network) checks: outbox eventually empty, invoice saga completes, no duplicate ledger entries; not just "pods restart" |
| 077 | Metrics and dashboards | Prometheus scrapes /metrics on every pod (prom-client); Grafana dashboards: request rate, error rate, queue depth, DB connections; M6.9 only (no OpenTelemetry) |

### M7: CI/CD, Readiness, Contracts (ADR 078–081)

Parallel CI, deployment smoke, security scans, load tests, contract freeze, go-live tools.

| ADR | Title | Summary |
|-----|-------|---------|
| 078 | Parallel CI jobs | Six parallel jobs (lint+typecheck, unit, integration sharded, build, e2e, kustomize); npm cache per job; protected main (PR required, 8 checks) |
| 079 | Deploy smoke on kind | Every PR builds images, deploys to kind, runs smoke walk; tag-based releases (v1.0.0 → build + push to GHCR); deployment gate is smoke passing on kind |
| 080 | Security scanners in CI | Four scanners: trivy (image CVE), npm audit (dependency CVE), oxlint security rules, semgrep (code patterns); policy files in repo (.trivyignore, .semgrepignore) |
| 081 | Load tests on kind | k6 tests for critical paths (login, create invoice, confirm invoice, payment allocation); target: 100 req/s sustained, p95 <500ms; runs on kind with HPA enabled |

### M7 (continued): Documentation and Acceptance (no new ADRs, see docs/)

M7.5–M7.8 deliverables are runbooks, explanations, OpenAPI contract freeze, ADR index (this file), architecture diagrams, and acceptance script — documented in `docs/runbooks/`, `docs/explanation_for_me/`, `docs/api/`, `docs/architecture.md`, and `scripts/acceptance.sh`.

### P0: Mobile-readiness gates (ADR 085–)

The gate the mobile program depends on: a contract a client can be generated
from.

| ADR | Title | Summary |
|-----|-------|---------|
| 085 | Self-service account deletion | `DELETE /v1/me` anonymises the auth user and the sales customer in place, revokes every session, refuses on a non-zero balance or an open order, and retains the ledger/documents as the financial record |
| 086 | Named contract schemas | Every DTO is a `components.schemas` entry named after its contract export (`orderCreateMessageSchema` → `OrderCreateRequest`), referenced with `$ref`; generation fails on an inline body, a dangling `$ref` or an undocumented route |
| 087 | Customer order pricing | The server converts a customer order with the official rate current at pricing time and stores it; the client sends no `fxRate` (`422 forbidden_field`), so a client cannot price itself. No customer-scoped rate route |
| 088 | Gateway-wide Idempotency-Key replay guard | A global interceptor on every mutation, except six reasoned exemptions, replays the first answer from shared Redis; auth/session routes and the read-only stock-availability POST are exempt; an unavailable store is 503 |
| 089 | Global rate conversion and rate import | Price-list tiers convert on read/pricing with the current official rate (explicit tier wins, ROUND_HALF_UP at target scale, `no_price` without a rate); the gateway injects the rate and refuses it from customers; finance auto-imports the SP-Today USD:damascus sell rate every 300 s as `IMPORTED`; finance-only TCP 443 public egress |

## Cross-Cutting Themes

### Events and Saga
- 004 (outbox), 044 (production), 048–049 (invoice saga), 064 (money ledger consumers)

### Money and Precision
- 005 (libs/money), 025 (weighted average cost), 039 (production costing), 051 (payment allocation), 063 (exchange rates), 087 (customer order pricing), 089 (global conversion and rate import)

### Idempotency
- 006 (HTTP idempotency), 026 (purchase confirm), 049 (invoice saga), 072 (cleanup)

### State Machines
- 022 (stock adjustments), 024 (purchase invoice), 038 (production run), 047–048 (order and invoice), 058 (payroll)

### Security
- 010 (OTP HMAC), 011 (redaction), 012 (anti-enumeration), 016 (rate limiting), 074 (network isolation), 080 (security scanners)

### Deployment and Operations
- 007 (service scaffolding), 018 (Compose), 019–020 (k8s), 069 (Kustomize), 070 (graceful shutdown), 073 (backup), 076 (chaos)

### Testing Strategy
- 003 (libs/testing), 008 (CI workflow), 068 (M5 walk), 076 (chaos invariants), 079 (deploy smoke), 081 (load tests)

## Related Documentation

- **Architecture overview**: `docs/architecture.md` explains ledgers, events, service boundaries, and data flow with diagrams.
- **Runbooks**: `docs/runbooks/` covers operational incidents (DLQ, stuck invoice, failed backup, key rotation, etc.).
- **API contract**: `docs/api/openapi.md` and `docs/openapi/openapi.json` freeze the /v1 public contract for Flutter.
- **Design files**: `docs/design/` (service-specific schemas, events, rules) are the source of truth for tables and business logic.

## Status Markers

- **Accepted**: The decision is in force.
- **Superseded by ADR-XXX**: A later decision replaced this one; read both to understand the evolution.
- **Deprecated**: The decision is no longer recommended but may still exist in the codebase; migration plan in the superseding ADR.

If an ADR is superseded, the original file remains (institutional memory) and links to the replacement.

## Contributing

When you make an architectural decision:
1. Write it down before you forget the context.
2. Capture the problem, the alternatives you rejected, and the tradeoffs.
3. Update this index.
4. Reference the ADR in code comments where the decision is non-obvious (`// see ADR-049: invoice saga`).

The best time to write an ADR is when the decision is fresh and the alternatives are still vivid. A year later it's archaeology.
