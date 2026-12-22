# Bkdash ERP

A comprehensive ERP system for a plastic water-tank factory using rotational molding. Built with NestJS 12, PostgreSQL 18, RabbitMQ 4.3, and modern TypeScript practices.

## Overview

Bkdash manages the complete factory lifecycle: procurement of raw materials and fuel, production of water tanks (with recipes and fuel tracking), wholesale and retail sales with credit management, human resources with daily/monthly payroll, and financial accounting with dual-currency support.

### Business Model

- **Product**: Plastic water tanks (capacity × shape × color × layers)
- **Process**: Rotational molding with raw materials and fuel consumption
- **Channels**: Wholesale (credit with partial payments, price lists) and retail (walk-in cash sales)
- **Scope**: One location, one tenant, eight services

### Key Features

- **Dual Currency**: BASE and SECONDARY with exchange rate tracking on every document
- **Append-Only Ledgers**: Stock and money movements are immutable; corrections use reversing entries
- **Document State Machines**: Confirmed documents are never edited, only cancelled
- **Event-Driven**: Transactional outbox pattern with idempotent consumers
- **Idempotent HTTP**: Financial operations use `Idempotency-Key` headers
- **Passwordless Auth**: Email OTP (E.164 phone mandatory but not verified in v1)

## Architecture

### Services

| Service | Responsibility | Database |
|---------|---------------|----------|
| **gateway** | REST API entry, JWT verification, permissions, rate limiting | none |
| **auth** | Users, OTP, sessions, roles, permissions | bkdash_auth |
| **inventory** | Items, stock ledger, stocktakes | bkdash_inventory |
| **procurement** | Suppliers, purchase invoices, supplier payments & ledger | bkdash_procurement |
| **production** | Recipes (BOM), production runs, equipment, fuel usage | bkdash_production |
| **sales** | Customers, price lists, orders, invoices, payments, returns, customer ledger | bkdash_sales |
| **hr** | Workers, attendance, advances, deductions, payroll | bkdash_hr |
| **finance** | Accounts, expenses, money ledger, transfers, FX rates, metrics | bkdash_finance |
| **notification** | Email delivery (OTP, alerts), delivery log | bkdash_notification |

### Technology Stack

- **Runtime**: Node.js 24 LTS (ESM)
- **Framework**: NestJS 12 monorepo with Rspack builder
- **Language**: TypeScript 6 (strict mode)
- **Database**: PostgreSQL 18 with Prisma 7
- **Messaging**: RabbitMQ 4.3 series (topic exchange + outbox pattern)
- **Cache & Sessions**: Redis (ioredis)
- **Testing**: Vitest (unit), Testcontainers (integration), Supertest (HTTP)
- **Linting**: oxlint
- **Local Infra**: Docker Compose
- **Orchestration**: Kubernetes (kind for local, production-ready for later)
- **CI/CD**: GitHub Actions → GHCR

## Prerequisites

### Required Tools

- **WSL2** with Ubuntu LTS (Windows users) or native Linux/macOS
- **Docker**: Docker Desktop with WSL integration OR Docker Engine
- **Node.js**: 24 LTS (via fnm or nvm)
- **npm**: Bundled with Node (not pnpm or yarn)
- **Git**: For version control
- **GitHub CLI** (`gh`): For pull requests
- **kubectl, kind, helm**: For Kubernetes (local and production)

### System Requirements

- Minimum 8 GB RAM allocated to WSL2 (configure in `.wslconfig`)
- Repository cloned to `~/projects/bkdash` (NOT in `/mnt/c` on Windows)
- Private GitHub repository with Actions enabled

### Verification

```bash
# Check versions
node -v        # Should show v24.x.x
npm -v         # Should show 10.x or later
docker --version
gh --version
kubectl version --client
kind version
helm version

# Test Docker
docker run --rm hello-world

# Test kind
kind create cluster --name probe
kind delete cluster --name probe
```

## Getting Started

### 1. Clone and Install

```bash
git clone git@github.com:your-org/bkdash.git
cd bkdash
npm ci
```

### 2. Start Infrastructure

```bash
# Start PostgreSQL, Redis, RabbitMQ, Mailpit
npm run infra:up

# Verify all services are healthy
docker compose ps

# Access UIs
# - RabbitMQ Management: http://localhost:15672
# - Mailpit UI: http://localhost:8025
```

### 3. Setup Databases

```bash
# Run migrations for a service (example: auth)
npm run db:migrate -- auth

# Deploy migrations without prompts
npm run db:deploy -- auth
```

### 4. Development

```bash
# Type check
npm run typecheck

# Lint
npm run lint

# Run unit tests
npm test

# Run unit tests in watch mode
npm run test:watch

# Run integration tests
npm run test:int

# Build all services
npm run build

# Start the gateway in watch mode (loads .env when present)
npm run dev

# Or pass a Nest CLI project to the generic watch command
npm run start:dev -- gateway
```

## Command Reference

### Infrastructure

| Command | Description |
|---------|-------------|
| `npm run infra:up` | Start all infrastructure services (Docker Compose) |
| `npm run infra:down` | Stop infrastructure services |
| `npm run infra:reset` | Stop services and remove volumes (fresh start) |

### Development

| Command | Description |
|---------|-------------|
| `npm ci` | Clean install dependencies (use in CI and after pull) |
| `npm run lint` | Lint code with oxlint |
| `npm run typecheck` | Type check without emitting files |
| `npm run format` | Format code with Prettier |
| `npm test` | Run unit tests (Vitest) |
| `npm run test:watch` | Run unit tests in watch mode |
| `npm run test:int` | Run integration tests (Testcontainers) |
| `npm run test:cov` | Run tests with coverage report |
| `npm run build` | Build all services (production bundles) |
| `npm run openapi:generate` | Regenerate `docs/openapi/openapi.json` from the gateway routes |
| `npm run openapi:check` | Regenerate the contract and fail if the committed file is stale |

### Prisma

| Command | Description |
|---------|-------------|
| `npm run prisma:sync-common` | Copy common.prisma to all services |
| `npm run prisma:generate` | Generate Prisma clients for all services |
| `npm run prisma:validate` | Validate all Prisma schemas |
| `npm run db:migrate -- <service>` | Create and apply migration interactively |
| `npm run db:deploy -- <service>` | Apply pending migrations without prompts |

### Service Generation

| Command | Description |
|---------|-------------|
| `npm run gen:service -- <name>` | Generate a new service from template |

### Application

| Command | Description |
|---------|-------------|
| `npm run start` | Start the default app |
| `npm run dev` | Start the gateway in watch mode (loads `.env` when present) |
| `npm run start:dev` | Start in watch mode (pass a project, e.g. `-- gateway`) |
| `npm run start:debug` | Start with debugger attached |
| `npm run start:prod` | Start built production bundle |

## Docker Images

Every service is built from the repository's single `Dockerfile`; the
`SERVICE` build argument selects `apps/<service>`. The runtime target is
the default, and the migration job has its own target:

```bash
# Service image (runtime is the default target)
docker build --build-arg SERVICE=auth -t bkdash/auth:local .

# Migration image
docker build --target migrate -t bkdash/migrate:local .
```

The service images use `node:24-slim`, run as the non-root `appuser`
(uid/gid 10001), listen on port 3000 and use node's own fetch for the
`/health/live` healthcheck. They contain production dependencies only,
pruned of development files and unused Prisma/libphonenumber builds
(ADR-083). On amd64 the service images are about 392–393 MB displayed and
the migrate image about 476 MB; the five services share most layers, so
one more service adds about 90 MB of unique disk. `docker images` shows
uncompressed layer sums, not disk usage — use `docker system df -v` for
that.

For a local kind cluster, `npm run k8s:up` builds and loads the images and
runs the migration Jobs. It rebuilds an image when the baked content hash
of the Dockerfile, package manifests, lockfile or prune scripts changes;
application source changes still need an explicit rebuild. Set
`K8S_REBUILD_IMAGES=1` to force a rebuild. See
`docs/OPTIMIZATION-RESULTS.md` for measurements and validation.

## Project Structure

```
bkdash/
├── apps/                      # NestJS applications (services)
│   └── <service>/
│       ├── src/
│       │   ├── <feature>/
│       │   │   ├── <feature>.module.ts
│       │   │   ├── <feature>.controller.ts
│       │   │   ├── <feature>.service.ts
│       │   │   ├── <feature>.repository.ts
│       │   │   ├── dto/
│       │   │   └── domain/
│       │   └── main.ts
│       └── prisma/
│           └── schema/
│               ├── schema.prisma
│               └── common.prisma (synced)
├── libs/                      # Shared libraries
│   ├── common/               # Config, logging, exceptions, health, business-date
│   ├── contracts/            # Event envelope types and schemas
│   ├── messaging/            # RabbitMQ topology, publisher, consumer, RPC
│   ├── outbox/               # Transactional outbox pattern
│   ├── money/                # Money and Quantity types with decimal precision
│   ├── idempotency/          # HTTP idempotency interceptor
│   └── testing/              # Testcontainers helpers
├── deploy/
│   ├── compose/              # Docker Compose for local infrastructure
│   └── k8s/                  # Kubernetes manifests (base + overlays)
├── docs/
│   ├── design/               # Service-by-service design docs (source of truth)
│   ├── tasks/                # Milestone task breakdowns (m0 - m7)
│   ├── prompts/              # Ready-to-paste prompts for common tasks
│   ├── adr/                  # Architecture Decision Records
│   └── runbooks/             # Operational procedures
├── tools/                     # Build and development scripts
├── .kit/                      # Local project kit (untracked)
│   ├── steering/             # Engineering conventions for contributors
│   └── specs/                # Spec-driven task sessions
├── .github/
│   └── workflows/            # CI/CD workflows
├── package.json              # Single root package.json (no workspaces)
├── package-lock.json         # Committed lockfile
├── tsconfig.json             # TypeScript config
├── nest-cli.json             # NestJS CLI config
├── vitest.config.ts          # Test configuration
├── .oxlintrc.json            # Linter config
├── .prettierrc               # Formatter config
├── .editorconfig             # Editor settings
├── .nvmrc                    # Node version
└── .gitignore
```

## Naming Conventions

- **Files**: kebab-case (`user-profile.service.ts`)
- **Classes**: PascalCase (`UserProfileService`)
- **Prisma Models**: PascalCase singular with `@@map` to snake_case plural tables
- **Prisma Fields**: camelCase with `@map` to snake_case columns
- **Event Types**: `<producer>.<entity>.<action>.v<N>` (e.g., `sales.invoice.confirmed.v1`)
- **Routing Keys**: Equal to event type

## Development Workflow

### Creating a New Service

```bash
# Generate service skeleton
npm run gen:service -- myservice

# Sync common Prisma schema
npm run prisma:sync-common

# Create initial migration
npm run db:migrate -- myservice

# Optional: run the service's bootstrap seed (if it carries prisma/seed)
npm run db:seed -- myservice

# Implement features following the design docs
# (See docs/design/ for service-specific specifications)

# Run checks
npm run typecheck
npm run lint
npm test
npm run build
```

### Adding a Feature

1. Read the feature design in `docs/design/<service>.md`
2. Write domain logic with unit tests first
3. Implement controller, service, and repository
4. Add Prisma schema changes (new migration, never edit old ones)
5. Run verification commands
6. Record architectural decisions in `docs/adr/` if needed

### Making a Pull Request

```bash
# Create feature branch
git checkout -b feature/my-feature

# Make changes and commit
git add .
git commit -m "feat(service): add feature description"

# Push and create PR
git push -u origin feature/my-feature
gh pr create --fill
```

## Configuration

### Environment Variables

Create a `.env` file in the repository root (never commit this file):

```bash
# Database (one per service)
# NOTE: PostgreSQL is published on host port 5434 (not 5432/5433) because
# those ports are used by other Docker projects running on this machine.
AUTH_DATABASE_URL="postgresql://bkdash_auth_user:password@localhost:5434/bkdash_auth"
INVENTORY_DATABASE_URL="postgresql://bkdash_inventory_user:password@localhost:5434/bkdash_inventory"
# ... (repeat for each service)

# RabbitMQ
RABBITMQ_URL="amqp://guest:guest@localhost:5672"

# Redis
REDIS_URL="redis://localhost:6380"

# Email (apps/notification). Set both credentials to send through SMTP with
# Gmail's defaults; leave either empty to keep Mailpit on localhost:1025.
NOTIFICATION_SMTP_USER=""
NOTIFICATION_SMTP_PASSWORD=""

# JWT Keys (generate with openssl)
JWT_PUBLIC_KEY="..."
JWT_PRIVATE_KEY="..."

# Application
BASE_CURRENCY="SYP"
SECONDARY_CURRENCY="USD"
FACTORY_TIMEZONE="Asia/Damascus"
```

See `deploy/compose/.env.example` for a complete template. When the stack runs
through Compose, put `NOTIFICATION_SMTP_USER`/`NOTIFICATION_SMTP_PASSWORD` in
`deploy/compose/.env` instead: Compose reads that file, not this root `.env`,
and the notification container logs `smtpMode=mailpit` when real delivery is
off.

## Key Concepts

### Money Handling

- All amounts use `Decimal` (never Float)
- Precision: amounts (18,2), prices/costs/FX (18,6), quantities (18,3), valuations (18,4)
- Every document stores `currency`, `fxRate`, and `totalBase`
- Party balances are tracked per currency
- Rounding: `ROUND_HALF_UP`

### Event-Driven Messaging

- Events published to `bkdash.events` topic exchange
- Transactional outbox ensures at-least-once delivery
- Consumers are idempotent via `processed_messages` table
- Retry policy: 1 attempt + 3 retries (delays: 5s, 30s, 5min), then DLQ
- RPC over RabbitMQ (not HTTP between services)

### Document Lifecycle

1. **DRAFT**: Editable, can be deleted
2. **CONFIRMING**: Saga in progress (sales invoices only)
3. **CONFIRMED**: Immutable, produces events
4. **CANCELLED**: Reversed by a cancellation document

Confirmed documents are never edited or deleted. Lines keep snapshots (SKU, name, unit, price).

### Idempotency

- Financial HTTP operations require `Idempotency-Key` header
- Key scope: `userId + routePath`
- 24-hour expiration
- Responses: `201` (created), `409` (conflict), `422` (different body), cached response (replay)

## Testing Strategy

### Unit Tests (Vitest)

- Test domain logic in isolation
- Mock external dependencies
- Run with `npm test`

### Integration Tests (Testcontainers)

- Test with real PostgreSQL, Redis, RabbitMQ containers
- Verify database operations, messaging flows
- Run with `npm run test:int`

### Property-Based Tests

- Use `fast-check` for decimal operations
- Build test data from integers or strings (never floats)

## Troubleshooting

### Infrastructure Issues

```bash
# Check container status
docker compose ps

# View logs
docker compose logs postgres
docker compose logs rabbitmq
docker compose logs redis
docker compose logs minio

# Reset everything
npm run infra:reset
npm run infra:up
```

### Database Issues

```bash
# Check connection
psql $AUTH_DATABASE_URL -c "SELECT version();"

# Reset a service database
npm run infra:reset
npm run db:deploy -- auth
```

### Build Issues

```bash
# Clean install
rm -rf node_modules package-lock.json
npm install

# Regenerate Prisma clients
npm run prisma:generate

# Clean build
rm -rf dist
npm run build
```

## Documentation

- **Design**: `docs/design/` — Service specifications, tables, events, business rules
- **Tasks**: `docs/tasks/` — Milestone breakdowns (m0 through m7)
- **ADRs**: `docs/adr/` — Architectural decisions with context and consequences (index in `docs/adr/README.md`)
- **Prompts**: `docs/prompts/` — ready-to-paste prompts for common tasks
- **API contract**: `docs/openapi/openapi.json` (generated) and `docs/api/openapi.md` — money conventions, pagination, error-code catalog, versioning
- **Runbooks**: `docs/runbooks/` — operational procedures: `dlq.md`, `invoice-stuck-confirming.md`, `inventory-event-failed.md`, `failed-backup.md`, `backup-restore.md`, `rotate-jwt-keys.md`, `rotate-database-passwords.md`, `adding-a-new-service.md`, `go-live.md`, `load.md`, `chaos.md`

## Contributing

1. Read the relevant design document in `docs/design/`
2. Check existing ADRs in `docs/adr/`
3. Follow the coding conventions in `.kit/steering/structure.md`
4. Write tests first (TDD for domain logic)
5. Run all checks before committing
6. Write clear commit messages (conventional commits)
7. Create a pull request with a meaningful description

## CI/CD

GitHub Actions workflow (`.github/workflows/ci.yml`) runs on every pull request
as six parallel jobs:

| Job | Gates |
|-----|-------|
| Lint and typecheck | `npm run lint`, `npm run typecheck` |
| Unit tests | `npm test` |
| Integration (INT1 / INT2 / INT3) | `npm run test:int:1` / `:2` / `:3` over Testcontainers |
| Build | `npm run build`, `npm run prisma:validate` |
| Boot smoke (e2e) | `npm run test:e2e` |
| Kustomize | `kubectl kustomize` + `kubeconform` for the dev, prod-like and staging overlays. The staging render substitutes a CI-only host for the committed `staging.example.invalid` placeholder, so the replacement check runs instead of failing on the default. |

Every job installs with `npm ci` on the Node version from `.nvmrc` (24) with
the npm cache enabled, and regenerates the gitignored Prisma clients before
its gate. `main` is protected: a mandatory pull request plus the required
checks above, merged squash-only to keep the history linear.
`.github/dependabot.yml` opens weekly update pull requests for npm and for the
GitHub Actions the workflows pin.

Two more workflows carry the deployment half:

- **Deploy smoke** (`.github/workflows/deploy-smoke.yml`, every pull request)
  creates a kind cluster on the runner, builds and loads the images for the
  commit, applies the dev overlay through `npm run k8s:up`, and runs the
  acceptance walks `scripts/smoke-m1.sh` through `scripts/smoke-m5.sh` against
  the Gateway on `localhost:8080`. On failure the pods, events, descriptions
  and logs of the cluster are uploaded as the `kind-logs` artifact. The walks
  take about 50 minutes.
- **Release** (`.github/workflows/release.yml`, every `v*` tag) publishes
  `ghcr.io/<owner>/bkdash-<service>:<tag>` — the migration image included —
  and creates a GitHub Release with generated notes and the rendered manifests
  attached: the dev overlay on the release tag, the prod-like overlay on the
  published digests.

## License

UNLICENSED - Private project

## Support

For questions or issues:
1. Check `docs/design/` for specifications
2. Review `docs/adr/` for architectural context
3. Consult `.kit/steering/` for development guidelines
4. Ask in the team channel

---

**Last Updated**: 2026-11-28  
**Version**: 0.1.0 (M7 — hardening and readiness)
