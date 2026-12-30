# Bkdash Backend

![NestJS](https://img.shields.io/badge/NestJS-12-E0234E?logo=nestjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-6-3178C6?logo=typescript&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-24-5FA04E?logo=nodedotjs&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-18-4169E1?logo=postgresql&logoColor=white)
![Prisma](https://img.shields.io/badge/Prisma-7-2D3748?logo=prisma&logoColor=white)
![RabbitMQ](https://img.shields.io/badge/RabbitMQ-4.3-FF6600?logo=rabbitmq&logoColor=white)
![Redis](https://img.shields.io/badge/Redis-8-DC382D?logo=redis&logoColor=white)
![MinIO](https://img.shields.io/badge/MinIO-S3%20object%20store-C72E49?logo=minio&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-Images-2496ED?logo=docker&logoColor=white)
![Kubernetes](https://img.shields.io/badge/Kubernetes-kind-326CE5?logo=kubernetes&logoColor=white)
![Prometheus](https://img.shields.io/badge/Prometheus-Metrics-E6522C?logo=prometheus&logoColor=white)
![GitHub Actions](https://img.shields.io/badge/GitHub_Actions-CI%2FCD-2088FF?logo=githubactions&logoColor=white)

Backend platform for the Bkdash plastic water-tank factory ERP. It is a NestJS
12 monorepo with a public gateway, eight domain services, one PostgreSQL database
per service, RabbitMQ messaging and Redis runtime state.

## Contents

- [Overview](#overview)
- [Services](#services)
- [Architecture](#architecture)
- [Technology stack](#technology-stack)
- [Project structure](#project-structure)
- [Prerequisites](#prerequisites)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [Development commands](#development-commands)
- [Docker images and containers](#docker-images-and-containers)
- [Kubernetes](#kubernetes)
- [Release versions](#release-versions)
- [Security](#security)
- [Availability and operations](#availability-and-operations)
- [Testing](#testing)
- [CI/CD](#cicd)
- [Documentation](#documentation)
- [Troubleshooting](#troubleshooting)

## Overview

Bkdash tracks the complete factory lifecycle: procurement of raw materials and
fuel, production of water tanks with recipes and fuel usage, wholesale and
retail sales with credit management, HR with daily and monthly payroll, and
accounting in a base and a secondary currency.

Key behaviours:

- **Append-only ledgers** for stock and money. A correction is a reversal, never
  an edit.
- **Immutable confirmed documents.** Draft documents can change; confirmed
  documents can only be cancelled or reversed through defined flows.
- **Transactional outbox** for reliable event publishing and idempotent
  consumers for at-least-once delivery.
- **Gateway idempotency** with `Idempotency-Key` and a Redis replay store, plus
  service-side idempotency inside money transactions.
- **Passwordless auth** with email OTP, RS256 JWTs, rotating refresh tokens and
  permission claims.
- **Decimal money.** Amounts, prices, rates and quantities cross the API as
  decimal strings, never floating-point numbers.

## Services

| Service | Responsibility | Database |
|---|---|---|
| `gateway` | Public `/v1` REST entry: JWT verification, permissions, rate limits, idempotency, RPC forwarding, `/v1/config`, OpenAPI | none |
| `auth` | Users, OTP, sessions, refresh-token rotation, roles, permissions, account deletion | `bkdash_auth` |
| `inventory` | Units, categories, items, tank specs, stock ledger, balances, adjustments, stocktakes, item image API | `bkdash_inventory` |
| `procurement` | Suppliers, purchase invoices, supplier payments and supplier ledger | `bkdash_procurement` |
| `production` | Recipes/BOMs, production runs, equipment, fuel usage | `bkdash_production` |
| `sales` | Customers, price lists, orders, invoices, payments, cash sale, returns, customer ledger | `bkdash_sales` |
| `hr` | Workers, attendance, advances, deductions, payroll periods | `bkdash_hr` |
| `finance` | Accounts, expenses, transfers, money ledger, exchange rates, reports, dashboard metrics | `bkdash_finance` |
| `notification` | OTP and alert email, delivery ledger, optional FCM push, daily owner summary | `bkdash_notification` |

Each service owns its schema and exposes internal RPC handlers over RabbitMQ.
Only the gateway is public. The API contract currently documents 154
operations, 154 response models and 67 request models.

## Architecture

```mermaid
flowchart TB
    Client[Flutter apps and API clients] --> GW[gateway]
    GW -->|auth.* RPC| Auth[auth]
    GW -->|domain RPC| Services[inventory, procurement, production, sales, hr, finance]
    GW -->|notification RPC| Notif[notification]
    Auth --> MQ[[RabbitMQ topic exchange]]
    Services --> MQ
    Notif --> MQ
    Services --> Outbox[(outbox_events)]
    Auth --> PG[(one PostgreSQL database per service)]
    Services --> PG
    GW --> Redis[(Redis: rate limits, replay, revocation)]
    Auth --> Redis
    MQ --> Consumers[consumers and sagas]
    Consumers --> Services
```

- Internal calls use RabbitMQ RPC, not HTTP between services.
- Cross-service work is event-driven. For example, confirming a sales invoice
  moves through `CONFIRMING` while inventory applies or rejects the stock move.
- The gateway holds no business database.
- The generated contract in `docs/openapi/openapi.json` is frozen in CI.

See [`docs/architecture.md`](docs/architecture.md) for the full model.

## Technology stack

| Layer | Technology |
|---|---|
| Runtime | Node.js 24 LTS, ESM |
| Framework | NestJS 12 monorepo with Rspack builder |
| Language | TypeScript 6 (strict) |
| Databases | PostgreSQL 18, Prisma 7, one schema per service |
| Messaging | RabbitMQ 4.3 (topic exchange, RPC, retry, DLQ), `amqplib` |
| Cache and state | Redis 8 (`ioredis`) |
| Object storage | Supabase Storage (preferred) or MinIO (S3 API), private `bkdash-item-images` bucket, short-lived signed GET URLs |
| Validation | Zod 4 |
| Auth | `jose` RS256 JWTs, email OTP |
| Email | Nodemailer with Handlebars templates; Mailpit for local testing |
| Push | Firebase Admin SDK (optional) |
| Metrics | `prom-client`, Prometheus text format |
| Logging | pino JSON with AsyncLocalStorage correlation ids |
| Security middleware | Helmet, NestJS throttler |
| Local infrastructure | Docker Compose (PostgreSQL, RabbitMQ, Redis, MinIO, Mailpit) |
| Orchestration | Kubernetes via kind locally; Gateway API with Envoy Gateway |
| Tests | Vitest, Testcontainers, Supertest, fast-check |
| Quality | oxlint, Prettier, TypeScript strict |
| CI/CD | GitHub Actions, GHCR image publishing |

## Project structure

```text
bkdash_backend/
├── apps/
│   ├── gateway/              # public REST, JWT guard, idempotency, OpenAPI
│   └── <service>/            # auth, inventory, procurement, production,
│                             # sales, hr, finance, notification
│       ├── src/
│       ├── prisma/schema/
│       └── test/
├── libs/
│   ├── common/               # config, logging, errors, health, metrics, dates
│   ├── contracts/            # Zod schemas and RPC/event message types
│   ├── messaging/            # topology, publisher, consumers, RPC
│   ├── outbox/               # transactional outbox service and worker
│   ├── money/                # exact decimal money and quantity types
│   ├── idempotency/          # service-side idempotency claim
│   ├── firebase/             # optional FCM client
│   └── testing/              # Testcontainers helpers
├── deploy/
│   ├── compose/              # local infrastructure and apps profile
│   └── k8s/                  # base, overlays, Gateway API, observability
├── docs/                     # design, API, ADRs, runbooks, verification
├── prisma/                   # common Prisma schema
├── scripts/                  # build, migration, ops, smoke and k6 scripts
├── security/                 # scanner thresholds and exceptions
├── tools/
├── Dockerfile                # one Dockerfile, SERVICE build argument
├── package.json
└── .github/workflows/        # CI, contract, security, deploy smoke, release
```

## Prerequisites

- Node.js 24 LTS (`.nvmrc`) and npm
- Docker Desktop or Docker Engine with Compose v2
- Git
- Optional for Kubernetes: `kind`, `kubectl`, `helm`
- 8 GB RAM minimum (16 GB recommended), 10 GB free disk

Check versions:

```bash
node -v
npm -v
docker --version
docker compose version
```

## Quick start

### 1. Install

```bash
npm ci
```

### 2. Configure local environment

```bash
cp deploy/compose/.env.example deploy/compose/.env
# Edit passwords and required secrets (JWT pair, OTP pepper)
cp .env.example .env
# Edit connection strings for host-run services
```

### 3. Start infrastructure

```bash
npm run infra:up
docker compose -f deploy/compose/docker-compose.yml ps
```

This starts PostgreSQL 18 on host port 5434, Redis 8 on 6380, RabbitMQ 4.3 on
5672 with management UI on 15672, MinIO on 9000 with console on 9001, and
Mailpit on 1025 with web UI on 8025. MinIO holds item images in the private
`bkdash-item-images` bucket; the bucket is created on the first upload and the
app reads images through short-lived signed links.

### 4. Apply database migrations

```bash
for svc in auth notification inventory procurement production sales hr finance; do
  npm run db:deploy -- "$svc"
done
```

Seed the bootstrap admin and base data:

```bash
npm run db:seed -- auth
```

### 5. Run the services

Full local stack with Compose (gateway, auth, notification, migrate, and the
six domain services: inventory, procurement, production, sales, hr, finance):

```bash
cd deploy/compose
docker compose --profile apps up -d --build
curl http://localhost:8081/health/live
```

Or run from source. Start each domain service, then the gateway:

```bash
npm run start:dev -- auth
npm run start:dev -- inventory
npm run start:dev -- procurement
npm run start:dev -- production
npm run start:dev -- sales
npm run start:dev -- hr
npm run start:dev -- finance
npm run start:dev -- notification
npm run dev                       # gateway with watch and .env, port 3000
```

Check health:

```bash
curl http://localhost:3000/health/live
curl http://localhost:8080/health/live   # kind cluster
curl http://localhost:8081/health/live   # compose gateway
```

For a full local cluster:

```bash
npm run k8s:up
```

## Configuration

Environment variables are validated at boot. Copy `.env.example` at the
repository root for host-run services and `deploy/compose/.env.example` for
Compose. Never commit real `.env` files or secrets.

Main groups:

| Group | Examples |
|---|---|
| Service databases | `AUTH_DATABASE_URL`, `INVENTORY_DATABASE_URL`, … |
| Messaging | `AUTH_RABBITMQ_URL`, `INVENTORY_RABBITMQ_URL`, … |
| Cache | `AUTH_REDIS_URL`, gateway Redis URL |
| Auth | `AUTH_OTP_PEPPER`, `AUTH_JWT_PRIVATE_KEY`, `AUTH_JWT_PUBLIC_KEY`, `AUTH_JWT_KID`, TTLs |
| Bootstrap admin | `BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_PHONE`, `BOOTSTRAP_ADMIN_NAME` |
| Email | `NOTIFICATION_SMTP_USER`, `NOTIFICATION_SMTP_PASSWORD`, optional host/port/from; empty credentials use Mailpit |
| Business | `BASE_CURRENCY` (SYP), `SECONDARY_CURRENCY` (USD), `FACTORY_TIMEZONE` (Asia/Damascus) |
| Push (optional) | `FIREBASE_SERVICE_ACCOUNT_JSON`, `FIREBASE_SERVICE_ACCOUNT_PATH`, `FIREBASE_PROJECT_ID` |
| Item image storage | Supabase: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, optional `SUPABASE_STORAGE_BUCKET`; MinIO fallback: `MINIO_ENDPOINT`, `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`, optional `MINIO_BUCKET` and `MINIO_PUBLIC_ENDPOINT` |

When `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are both set, item images
use a private Supabase Storage bucket (see
[`docs/runbooks/item-images-supabase.md`](docs/runbooks/item-images-supabase.md)).
Otherwise MinIO is used when its three credentials are set. With neither
backend configured, item image storage is disabled: the service still boots,
uploads fail with `service_unavailable`, and `imageUrl` is null. Every item
requires an image; orphaned MinIO uploads are pruned by the inventory
maintenance job.

## Development commands

| Command | Purpose |
|---|---|
| `npm run dev` | Gateway in watch mode with root `.env` |
| `npm run start:dev -- <service>` | Any service in watch mode |
| `npm run build` | Build apps and shared libraries |
| `npm run typecheck` | TypeScript check without emit |
| `npm run lint` | oxlint |
| `npm run format` | Prettier |
| `npm test` | Unit tests with Vitest |
| `npm run test:watch` | Unit tests in watch mode |
| `npm run test:cov` | Coverage |
| `npm run test:int` | Integration tests with Testcontainers |
| `npm run test:e2e` | End-to-end boot tests |
| `npm run openapi:generate` | Regenerate `docs/openapi/openapi.json` |
| `npm run errors:generate` | Regenerate `docs/openapi/error-codes.json` |
| `npm run prisma:generate` | Generate Prisma clients |
| `npm run prisma:validate` | Validate Prisma schemas |
| `npm run db:migrate -- <service>` | Create and apply a development migration |
| `npm run db:deploy -- <service>` | Apply committed migrations |
| `npm run db:seed -- <service>` | Run a service bootstrap seed |
| `npm run infra:up` | Start local infrastructure |
| `npm run infra:down` | Stop local infrastructure |
| `npm run infra:reset` | Stop and remove local volumes |
| `npm run k8s:up` | Create/update the kind cluster and deploy |
| `npm run k8s:down` | Delete the kind cluster |
| `npm run chaos` | Run the chaos drill against kind |

## Docker images and containers

All services use the single repository `Dockerfile`. The `SERVICE` build
argument selects `apps/<service>`. The default target is the runtime image; the
`migrate` target contains the Prisma CLI and applies migrations.

Build one service:

```bash
docker build --build-arg SERVICE=gateway -t bkdash/gateway:local .
docker build --build-arg SERVICE=inventory -t bkdash/inventory:local .
```

Build the migration image:

```bash
docker build --target migrate -t bkdash/migrate:local .
```

Build all Compose application images:

```bash
cd deploy/compose
docker compose --profile apps build
docker compose --profile apps up -d
```

Runtime image facts:

- Base image `node:24-slim`, production dependencies only.
- Runs as non-root `appuser` (uid/gid 10001).
- Listens on port 3000.
- Health check uses Node fetch against `/health/live`.
- Prunes development files and unused Prisma/libphonenumber builds (ADR-083).

The Compose `apps` profile runs all application services (`auth`,
`notification`, `gateway`, `inventory`, `procurement`, `production`, `sales`,
`hr` and `finance`) plus a one-shot `migrate` job. The gateway waits for the
domain services to become healthy before it starts, so a fresh `compose up`
does not send requests to queues with no consumer. The migration job applies
every service's committed migrations.

## Kubernetes

`deploy/k8s` contains one stage-neutral base and three overlays: `dev`,
`prod-like` and `staging`.

```bash
npm run k8s:up              # kind cluster, secrets, images, migrations, rollouts
npm run k8s:apply -- dev    # re-apply an overlay, schema jobs first
npm run k8s:diff -- dev     # read-only diff
npm run k8s:down
```

Local cluster facts:

- PostgreSQL 18, Redis 8, RabbitMQ 4.3, MinIO and Mailpit run in namespace `bkdash`.
- Envoy Gateway implements the Kubernetes Gateway API; cert-manager issues the
  local TLS certificate; metrics-server supports the HPAs.
- Host 8080 maps to HTTP on node port 80; host 8443 maps to HTTPS.
- Gateway runs 2–4 replicas with an HPA and PodDisruptionBudget.
- Only PostgreSQL, RabbitMQ, Redis and MinIO keep persisted data. Inventory
  still uses the local MinIO by default; set the optional `SUPABASE_URL` and
  `SUPABASE_SERVICE_ROLE_KEY` keys in the `bkdash-infra` Secret to prefer
  Supabase Storage instead.
- Daily backups dump all eight databases and the RabbitMQ definitions to a
  `postgres-backup` claim, keeping seven copies. Item images are not in the
  backup scope: the MinIO data claim has no snapshot or copy, and a Supabase
  bucket is managed separately.

Full details: [`deploy/k8s/README.md`](deploy/k8s/README.md).

## Release versions

Backend releases use Git tags matching `v*`. Pushing a tag runs
`.github/workflows/release.yml`, which:

1. builds and publishes every service image plus `bkdash-migrate` to GHCR as
   `ghcr.io/<owner>/bkdash-<service>:<tag>` and `sha-<short>`;
2. creates a GitHub Release with generated notes;
3. attaches `manifests-dev-<tag>.yaml` with the release tag;
4. attaches `manifests-prod-like-<tag>.yaml` with the published image digests.

```bash
git tag v1.0.0
git push origin v1.0.0
```

Contract-only releases use tags named `contract-vX.Y.Z`; bump the contract
version for breaking (major), additive (minor) or documentation (patch)
changes, then sync the frontend contract bundle.

## Security

- **Public surface:** only `GET /v1/config` and five auth routes are public
  (6 of 154 operations). Every other operation requires a bearer JWT and
  declared permissions.
- **Auth:** email OTP with HMAC pepper, attempt and resend limits, RS256 JWTs,
  refresh rotation, Redis-backed revocation.
- **Gateway controls:** Helmet headers, IP and per-user rate limits, per-route
  budgets, stricter upload throttle, idempotency replay, strict Zod validation,
  request body size limit.
- **Network:** default-deny Kubernetes NetworkPolicies; TLS at Envoy Gateway;
  services are reachable only by the gateway.
- **Pods:** non-root users, dropped capabilities, no privilege escalation,
  read-only service accounts without mounted tokens, RuntimeDefault seccomp.
- **Secrets:** `.env` files are gitignored; Kubernetes Secrets are generated or
  supplied at deploy time; images contain no credentials.
- **Supply chain:** gitleaks on full history, `npm audit` gate for production
  dependencies, Trivy image scan, CodeQL gate. Thresholds and exceptions are in
  [`security/`](security/README.md).
- **Data protection:** PII redaction in logs, safe error envelopes with
  correlation ids, decimal money, audit trails.

## Availability and operations

- **Health:** liveness and readiness probes on every service. Readiness checks
  PostgreSQL, RabbitMQ and Redis where used, and returns 503 during drain.
- **Rolling updates:** `maxUnavailable: 0`, `maxSurge: 1`, 5-second preStop and
  45-second termination grace period.
- **Scaling:** gateway 2–4 replicas; prod-like overlays also scale sales and
  inventory; PodDisruptionBudgets protect all services.
- **Messaging reliability:** transactional outbox, publisher confirms, retry
  ladder (5 s, 30 s, 5 min, 30 min, 2 h), dead-letter queues, idempotent
  consumers.
- **Backup:** daily PostgreSQL custom-format dumps and RabbitMQ definitions,
  seven copies, restore into a fresh database with verification steps.
- **Observability:** `/metrics` on every service, optional Prometheus,
  Alertmanager and Grafana stack, alerts for service down, 5xx ratio, outbox
  lag, DLQ and push failures.
- **Maintenance:** nightly retention CronJobs per service database, daily owner
  summary email, hourly supplier reconciliation.
- **Item images:** private Supabase Storage bucket (preferred) or MinIO bucket
  with short-lived signed GET URLs; failed uploads and deletes are counted and
  alert through `BkdashItemImageStorageFailures`. Unreferenced MinIO objects
  are pruned nightly by the inventory maintenance job; Supabase objects are
  removed in the dashboard. Item images are not backed up; see
  `docs/runbooks/backup-restore.md`.

## Testing

- **Unit tests:** Vitest; domain logic and validation with mocks. Run `npm test`.
- **Integration tests:** Testcontainers start PostgreSQL, Redis and RabbitMQ.
  Run `npm run test:int`.
- **End-to-end tests:** boot real service wiring through Supertest and
  Testcontainers. Run `npm run test:e2e`.
- **Property tests:** fast-check for decimal and money rules.
- **Smoke and acceptance:** shell scripts `scripts/smoke-m1.sh` to
  `scripts/smoke-m5.sh` and `scripts/acceptance.sh` run against a live gateway.
- **Load and chaos:** k6 scripts in `scripts/k6/` and `scripts/chaos.mjs`.

## CI/CD

| Workflow | Trigger | Gates |
|---|---|---|
| `ci.yml` | Pull request | lint and typecheck, unit tests, three integration shards, build, boot e2e, kustomize and kubeconform |
| `contract-check.yml` | Pull request | regenerate OpenAPI and error catalog, fail stale files or breaking contract diff |
| `security.yml` | Pull request and main | gitleaks, npm audit gate, Trivy image scan, CodeQL gate |
| `deploy-smoke.yml` | Pull request | kind cluster, `k8s:up`, smoke walks, acceptance gate, load checks |
| `images.yml` | Branch push | publish branch images to GHCR |
| `release.yml` | `v*` tag | publish release images and GitHub Release manifests |
| `staging-smoke.yml` | Nightly and manual | HTTPS staging smoke walk |

## Documentation

- [`docs/design/`](docs/design/) — service specifications, tables, events, rules
- [`docs/api/openapi.md`](docs/api/openapi.md) — API conventions and error catalog
- [`docs/openapi/openapi.json`](docs/openapi/openapi.json) — generated contract
- [`docs/adr/README.md`](docs/adr/README.md) — architecture decision index
- [`docs/runbooks/`](docs/runbooks/) — backup, restore, DLQ, rotation, retention,
  alerting, go-live, load, chaos
- [`docs/acceptance-checklist.md`](docs/acceptance-checklist.md) — readiness
- [`docs/architecture.md`](docs/architecture.md) — platform model
- [`deploy/compose/README.md`](deploy/compose/README.md) — local containers
- [`deploy/k8s/README.md`](deploy/k8s/README.md) — local cluster
- [`security/README.md`](security/README.md) — security gates

## Troubleshooting

```bash
# Container status and logs
docker compose -f deploy/compose/docker-compose.yml ps
docker compose -f deploy/compose/docker-compose.yml logs gateway
docker compose -f deploy/compose/docker-compose.yml logs postgres

# Reset local stacks
npm run infra:reset
cd deploy/compose && docker compose --profile apps down

# Regenerate Prisma clients and build
npm run prisma:generate
rm -rf dist && npm run build
```

| Symptom | Likely cause | Fix |
|---|---|---|
| Port already in use | Another local stack uses 5432/5433/8080/8081 | Set alternate ports in `deploy/compose/.env` or stop `bkdash-gateway` before `k8s:up` |
| Gateway 503 | Auth or broker unavailable | Check `docker compose ps`, Mailpit and RabbitMQ logs |
| Migration fails | Missing `deploy/compose/.env` or database not ready | Start infrastructure, verify health, rerun `db:deploy` |
| OpenAPI check fails on Windows cmd | POSIX env syntax in npm script | Run the generator through Git Bash: `OPENAPI_OUT=docs/openapi/openapi.json npx vitest run --config ./vitest.config.e2e.ts apps/gateway/test/openapi.generate.e2e-spec.ts` |

## License

UNLICENSED — private project.
