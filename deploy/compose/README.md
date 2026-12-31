# Bkdash Local Compose Stack

![Docker](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)

Docker Compose configuration for local Bkdash development. It runs the
supporting infrastructure and, with the `apps` profile, a containerized subset
of the application services.

## Services

| Service | Image | Host ports | Purpose |
|---|---|---|---|
| PostgreSQL 18 | `postgres:18-alpine` | `5434 → 5432` | Eight domain databases, one app template database and one user per database |
| RabbitMQ 4.3 | `rabbitmq:4.3-management-alpine` | `5672` AMQP, `15672` management UI | Broker for RPC and events |
| Redis 8 | `redis:8-alpine` | `6380 → 6379` | Cache, OTP state, rate limits, idempotency replay |
| MinIO | `coollabsio/minio:RELEASE.2025-04-22T22-12-26Z` | `9000` S3 API, `9001` console | Private object store for item images |
| Mailpit v1.33.1 | `axllent/mailpit:v1.33.1` | `1025` SMTP, `8025` web UI | Local email inbox |

Host ports are offset from defaults so the stack can run beside other Docker
projects.

`apps` profile:

| Service | Container | Port | Notes |
|---|---|---|---|
| `gateway` | `bkdash-gateway` | `8081 → 3000` (`GATEWAY_PORT`) | Only published app port; waits for all services |
| `auth` | `bkdash-auth` | internal `3000` | Talks to PostgreSQL, Redis and RabbitMQ |
| `notification` | `bkdash-notification` | internal `3000` | Sends OTP and alert email through Mailpit or SMTP |
| `inventory` | `bkdash-inventory` | internal `3000` | Catalog, stock and item images (Supabase or MinIO) |
| `procurement` | `bkdash-procurement` | internal `3000` | Suppliers, purchases and payments |
| `production` | `bkdash-production` | internal `3000` | Equipment, recipes, runs, fuel and reports |
| `sales` | `bkdash-sales` | internal `3000` | Customers, orders, invoices and returns |
| `hr` | `bkdash-hr` | internal `3000` | Workers, attendance and payroll |
| `finance` | `bkdash-finance` | internal `3000` | Accounts, expenses, transfers and reports |
| `apps-migrate` | `bkdash-migrate` | — | One-shot job applying migrations for all eight service databases |

The six domain services (`inventory`, `procurement`, `production`, `sales`,
`hr`, `finance`) talk to the gateway over RabbitMQ. They start after
`apps-migrate` completes and report healthy before the gateway starts, so a
fresh `docker compose --profile apps up -d` serves data without running the
domain services from source. `inventory` receives only the optional Supabase
variables (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`,
`SUPABASE_STORAGE_BUCKET`) from `deploy/compose/.env` and falls back to the
compose MinIO service when the URL and service key are blank.

## Quick start

### 1. Configure

```bash
cp .env.example .env
# Change passwords and set the required auth secrets:
# AUTH_OTP_PEPPER, AUTH_JWT_PRIVATE_KEY, AUTH_JWT_PUBLIC_KEY
```

Generate the secret values as described in `.env.example`. Never commit `.env`.

### 2. Start infrastructure

```bash
# From the repository root
npm run infra:up

# Or from this folder
docker compose up -d
```

Verify:

```bash
docker compose ps
```

All five infrastructure services should report healthy.

### 3. Start the application subset

```bash
docker compose --profile apps up -d --build
```

The migration job runs first and applies every service's committed migrations
(`auth`, `inventory`, `notification`, `procurement`, `production`, `sales`,
`hr`, `finance`), including the domain services that run from source. `auth`
and `notification` start after it completes. Verify:

```bash
curl http://localhost:8081/health/live
curl http://localhost:8081/v1/config
```

### 4. Access UIs and endpoints

- RabbitMQ management: http://localhost:15672 (`RABBITMQ_DEFAULT_USER` /
  `RABBITMQ_DEFAULT_PASS` from `.env`)
- MinIO console: http://localhost:9001 (`MINIO_ACCESS_KEY` /
  `MINIO_SECRET_KEY` from `.env`)
- Mailpit inbox: http://localhost:8025 (no login)
- Gateway: http://localhost:8081

## Connection strings

From host-run services:

```text
PostgreSQL: postgresql://bkdash_auth_user:auth_password_change_me@localhost:5434/bkdash_auth
RabbitMQ:   amqp://admin:admin_password_change_me@localhost:5672
Redis:      redis://:redis_password_change_me@localhost:6380
SMTP:       localhost:1025 (no auth)
MinIO S3:   http://localhost:9000 (MINIO_ACCESS_KEY / MINIO_SECRET_KEY)
Bucket:     bkdash-item-images (created on first image upload, stays private)
```

Use container names (`postgres`, `rabbitmq`, `redis`, `minio`, `mailpit`) inside
the Compose network. Services that store item images (inventory) use the local
MinIO stack through `MINIO_ENDPOINT`, `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`
and `MINIO_PUBLIC_ENDPOINT` (`http://localhost:9000` for signed links read by a
browser). Setting `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` in
`deploy/compose/.env` prefers Supabase Storage over MinIO instead; set
`SUPABASE_STORAGE_BUCKET` to the bucket holding the existing image keys so
stored items keep resolving (see `docs/runbooks/item-images-supabase.md`).

## Email delivery

The notification service uses Mailpit when `NOTIFICATION_SMTP_USER` and
`NOTIFICATION_SMTP_PASSWORD` are empty or unset. Setting both switches delivery
to SMTP with Gmail defaults. Compose reads `deploy/compose/.env`, not the
repository root `.env`.

After changing credentials, recreate notification:

```bash
docker compose --profile apps up -d --build --no-deps notification
docker compose logs notification | grep smtp_transport
```

The log shows `smtpMode` as `mailpit` or `smtp`. Smoke scripts that read OTP
codes from Mailpit need Mailpit mode.

Run the login smoke walk:

```bash
# From the repository root, with the Compose gateway running
GATEWAY_URL=http://localhost:8081 scripts/smoke-m1.sh
```

## Databases

`init-postgres.sh` creates one database and user per service when the data
volume is empty:

1. `bkdash_auth` — `bkdash_auth_user`
2. `bkdash_inventory` — `bkdash_inventory_user`
3. `bkdash_procurement` — `bkdash_procurement_user`
4. `bkdash_production` — `bkdash_production_user`
5. `bkdash_sales` — `bkdash_sales_user`
6. `bkdash_hr` — `bkdash_hr_user`
7. `bkdash_finance` — `bkdash_finance_user`
8. `bkdash_notification` — `bkdash_notification_user`
9. `bkdash_app` — `bkdash_app_user` (template app, M0.6)

Credentials come from `.env`. List databases:

```bash
docker compose exec postgres psql -U postgres -c "\l"
```

## Volumes

| Volume | Contents |
|---|---|
| `bkdash-postgres-data` | PostgreSQL data |
| `bkdash-rabbitmq-data` | RabbitMQ data |
| `bkdash-redis-data` | Redis AOF persistence |
| `bkdash-minio-data` | Item image objects |
| `bkdash-mailpit-data` | Stored test emails |

## Management

```bash
# From the repository root
npm run infra:up
npm run infra:down
npm run infra:reset     # removes volumes and data

# From this folder
docker compose logs -f gateway
docker compose restart postgres
docker compose --profile apps down
```

`infra:reset` deletes local data. Use it only for a fresh local start.

## Health checks

| Service | Check | Interval | Retries |
|---|---|---|---|
| PostgreSQL | `pg_isready` | 10s | 5 |
| RabbitMQ | `rabbitmq-diagnostics` | 15s | 5 |
| Redis | `redis-cli` ping | 10s | 5 |
| MinIO | `mc ready local` | 10s | 5 |
| Mailpit | `/mailpit readyz` | 10s | 3 |

Application containers use Node fetch against `/health/live`.

## Environment variables

See `.env.example` for all variables. Required values:

- All `*_DB_PASSWORD` values
- `POSTGRES_ROOT_PASSWORD`
- `RABBITMQ_DEFAULT_PASS`
- `RABBITMQ_ERLANG_COOKIE`
- `REDIS_PASSWORD`
- `MINIO_SECRET_KEY`
- `AUTH_OTP_PEPPER`, `AUTH_JWT_PRIVATE_KEY`, `AUTH_JWT_PUBLIC_KEY` for the app profile

Optional: `POSTGRES_PORT` (default 5434), `GATEWAY_PORT` (default 8081), MinIO
ports and bucket name (`MINIO_PORT`, `MINIO_CONSOLE_PORT`, `MINIO_ACCESS_KEY`,
`MINIO_BUCKET`, `MINIO_PUBLIC_ENDPOINT`), Supabase Storage (`SUPABASE_URL`,
`SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_STORAGE_BUCKET`), image version
overrides.

## RabbitMQ and Redis configuration

- RabbitMQ: memory high watermark 60%, disk free limit 2 GB, Erlang cookie from
  `.env`.
- Redis: 256 MB max memory, `allkeys-lru` eviction, AOF every second, password
  required.

## Troubleshooting

| Problem | Cause | Fix |
|---|---|---|
| Port bind error | Another stack uses the host port | Change `POSTGRES_PORT` or stop the other container |
| `AUTH_OTP_PEPPER` / JWT variable missing | Required app secret is unset | Set it in `deploy/compose/.env` |
| Mailpit empty | Notification not running or SMTP mode active | Check logs; unset SMTP credentials for Mailpit mode |
| Init script did not run | Data volume already exists | `npm run infra:reset`, then start again |
| Postgres exits 127 with `Are you trying to mount a directory onto a file` | Docker Desktop kept a stale single-file bind mount for `init-postgres.sh` across a restart | Recreate only Postgres: `docker compose --profile apps up -d --force-recreate --no-deps postgres`. The named data volume is kept. Auth then reports `Can't reach database server at postgres` and the gateway answers 502 on `/v1/auth/refresh` until the database is reachable again |

## Production notes

This stack is for local development only. For production, change all passwords,
use a secret manager, enable TLS, restrict network access, back up volumes and
add monitoring and resource limits. The Kubernetes tree in `../k8s` shows the
production-shaped layout.
