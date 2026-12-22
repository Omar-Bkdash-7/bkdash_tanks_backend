# Bkdash Local Infrastructure

Docker Compose configuration for local development infrastructure.

## Services

| Service | Image | Host Ports | Purpose |
|---------|-------|-------|---------|
| **PostgreSQL 18** | `postgres:18-alpine` | 5434 → 5432 | Database server with 8 domain-service databases + template app database |
| **RabbitMQ 4.3** | `rabbitmq:4.3-management-alpine` | 5672 (AMQP), 15672 (UI) | Message broker with management UI |
| **Redis 8** | `redis:8-alpine` | 6380 → 6379 | Cache, sessions, rate limiting |
| **Mailpit** | `axllent/mailpit:latest` | 1025 (SMTP), 8025 (UI) | Email testing tool |
| **MinIO** | `minio/minio:RELEASE.2025-04-22T22-12-26Z` | 9000 (S3 API), 9001 (Console) | Private object store for item images |

Host ports are deliberately offset from the standard defaults (PostgreSQL 5434, Redis 6380) so this stack can run alongside other Docker projects that already use ports `5432`, `5433` and `6379`. Override them via `POSTGRES_PORT` (see `Environment Variables` below).

## Quick Start

### 1. Copy Environment File

```bash
cp .env.example .env
# Edit .env and change all passwords
```

### 2. Start Services

```bash
# From project root
npm run infra:up

# Or directly
cd deploy/compose
docker compose up -d
```

### 3. Verify Health

```bash
docker compose ps
```

All services should show "healthy" status.

### 4. Access UIs

- **RabbitMQ Management**: http://localhost:15672
  - Username: `admin` (from `.env`)
  - Password: `admin_password_change_me` (from `.env`)

- **Mailpit UI**: http://localhost:8025
  - View all sent emails
  - No authentication required

- **MinIO Console**: http://localhost:9001
  - Username: `MINIO_ACCESS_KEY` (from `.env`, default `minioadmin`)
  - Password: `MINIO_SECRET_KEY` (from `.env`)
  - The `bkdash-item-images` bucket is created on the first image upload and stays private; the app reads images through short-lived signed links.

### 5. Connect from Applications

**PostgreSQL** (example for auth service):
```
postgresql://bkdash_auth_user:auth_password_change_me@localhost:5434/bkdash_auth
```

**RabbitMQ**:
```
amqp://admin:admin_password_change_me@localhost:5672
```

**Redis**:
```
redis://:redis_password_change_me@localhost:6380
```

**MinIO (S3)**:
```
endpoint: http://localhost:9000
access key: minioadmin (MINIO_ACCESS_KEY)
secret key: MINIO_SECRET_KEY
bucket: bkdash-item-images
```

**SMTP** (Mailpit):
```
Host: localhost
Port: 1025
Auth: none
```

The notification service uses Mailpit by default. Setting both
`NOTIFICATION_SMTP_USER` and `NOTIFICATION_SMTP_PASSWORD` in **this
directory's** `.env` switches it to SMTP with Gmail's submission defaults; no
host or sender is required. Compose does not read the repository-root `.env`,
so credentials kept there only reach a service started from source.

After changing the credentials, recreate the notification container so it
picks up the new environment (and rebuild it if the SMTP-selection code is
newer than the image):

```bash
docker compose --profile apps up -d --build --no-deps notification
docker compose logs notification | grep smtp_transport
```

The startup line shows `"smtpMode":"smtp"` when real delivery is active and
`"smtpMode":"mailpit"` when messages stay in the Mailpit UI. The M1.10 smoke
script reads the OTP from Mailpit, so it needs Mailpit mode: temporarily
unset the two credentials (or use a separate `--env-file`) when running it.

## Running the applications (M1.10)

The three services run from the repository's one `Dockerfile`, behind the
`apps` profile — only the gateway is published:

```bash
# From deploy/compose (builds the images on first run)
docker compose --profile apps up -d

# From the repository root: the whole M1 login flow over HTTP
GATEWAY_URL=http://localhost:8081 scripts/smoke-m1.sh
```

| Service | Container | Port | Notes |
|---------|-----------|------|-------|
| **gateway** | `bkdash-gateway` | `8081 → 3000` (`GATEWAY_PORT`) | the only published app port; 8081 leaves 8080 to the kind cluster |
| **auth** | `bkdash-auth` | internal `3000` | RPC over RabbitMQ, Redis, `bkdash_auth` |
| **notification** | `bkdash-notification` | internal `3000` | consumes `notification.otp.send`, sends through Mailpit by default (SMTP with credentials) |
| **migrate** | `bkdash-migrate` | — | one-shot: replays the committed migrations of auth + notification, then exits |

`auth` and `notification` start only after `apps-migrate` completes, so a
fresh volume never serves a query against a missing schema. The `migrate`
job uses the `migrate` Dockerfile stage because Prisma's CLI is a
devDependency and the slim runtime image cannot apply migrations.

The JWT pair and the OTP pepper come from `.env` (see `.env.example` for
the `openssl`/`base64` commands); in a cluster they come from a Secret.

The smoke script drives the real flow — register, OTP request, the code
read back from the Mailpit API, verify, `/me`, refresh, logout, and a
refresh that must fail — and exits non-zero on the first surprise.

## PostgreSQL Databases

The init script (`init-postgres.sh`) automatically creates 8 domain-service databases plus the template app database:

1. `bkdash_auth` → user: `bkdash_auth_user`
2. `bkdash_inventory` → user: `bkdash_inventory_user`
3. `bkdash_procurement` → user: `bkdash_procurement_user`
4. `bkdash_production` → user: `bkdash_production_user`
5. `bkdash_sales` → user: `bkdash_sales_user`
6. `bkdash_hr` → user: `bkdash_hr_user`
7. `bkdash_finance` → user: `bkdash_finance_user`
8. `bkdash_notification` → user: `bkdash_notification_user`
9. `bkdash_app` (template app, M0.6) → user: `bkdash_app_user`

Each database has its own user with full privileges. Credentials come from `.env`.

### Verify Databases

```bash
# List all databases
docker compose exec postgres psql -U postgres -c "\l"

# Connect to a specific database
docker compose exec postgres psql -U bkdash_auth_user -d bkdash_auth

# Check users
docker compose exec postgres psql -U postgres -c "\du"
```

## Management Commands

### Stop Services

```bash
npm run infra:down
# or
docker compose down
```

### Reset (Remove Volumes)

```bash
npm run infra:reset
# or
docker compose down -v && docker compose up -d
```

**⚠️ Warning**: This deletes all data including databases, messages, and emails.

### View Logs

```bash
# All services
docker compose logs -f

# Specific service
docker compose logs -f postgres
docker compose logs -f rabbitmq
docker compose logs -f redis
docker compose logs -f mailpit

# Last 100 lines
docker compose logs --tail=100 postgres
```

### Restart a Service

```bash
docker compose restart postgres
docker compose restart rabbitmq
```

## Volume Details

All data is stored in named Docker volumes:

- `bkdash-postgres-data`: PostgreSQL data at `/var/lib/postgresql`
- `bkdash-rabbitmq-data`: RabbitMQ data
- `bkdash-redis-data`: Redis AOF persistence
- `bkdash-mailpit-data`: Email storage
- `bkdash-minio-data`: item-image objects

### List Volumes

```bash
docker volume ls | grep bkdash
```

### Inspect a Volume

```bash
docker volume inspect bkdash-postgres-data
```

## Health Checks

Each service has a health check configured:

| Service | Check Command | Interval | Retries |
|---------|--------------|----------|---------|
| PostgreSQL | `pg_isready` | 10s | 5 |
| RabbitMQ | `rabbitmq-diagnostics ping` | 15s | 5 |
| Redis | `redis-cli ping` | 10s | 5 |
| Mailpit | `/mailpit readyz` | 10s | 3 |
| MinIO | `curl -f http://localhost:9000/minio/health/live` | 10s | 5 |

## Troubleshooting

### PostgreSQL Won't Start

```bash
# Check logs
docker compose logs postgres

# Common issue: permission on volume
docker compose down -v
docker volume rm bkdash-postgres-data
docker compose up -d
```

### Port Already In Use

If `npm run infra:up` fails with an error like
`failed to bind host port for 0.0.0.0:5433: ... address already in use`,
another project on this machine is already using that host port.

```bash
# See which process/container holds the port
ss -tlnp | grep 5434
docker ps --format "table {{.Names}}\t{{.Ports}}"

# Move this stack to another host port (e.g. 5435), then re-run:
# 1. Edit POSTGRES_PORT in .env
# 2. Restart the stack
npm run infra:down
npm run infra:up
```

This stack avoids the default `5432` and `5433` on purpose so it can coexist
with other local Docker projects that run PostgreSQL.

### RabbitMQ Management UI Not Loading

```bash
# Wait 30 seconds after start (RabbitMQ takes time to initialize)
docker compose logs rabbitmq

# Check if port is accessible
curl -I http://localhost:15672
```

### Init Script Not Running

The init script runs only on a fresh volume. To re-run:

```bash
# Remove marker file
docker compose exec postgres rm /var/lib/postgresql/.bkdash-initialized

# Restart postgres
docker compose restart postgres

# Check logs
docker compose logs postgres
```

### Connection Refused Errors

```bash
# Ensure services are healthy
docker compose ps

# If unhealthy, check logs
docker compose logs <service>

# Restart specific service
docker compose restart <service>
```

## Security Notes for Production

**⚠️ This configuration is for LOCAL DEVELOPMENT ONLY**

Before deploying to production:

1. **Change All Passwords**: Generate strong, unique passwords
2. **Use Docker Secrets**: Don't pass passwords as environment variables
3. **Enable SSL/TLS**: For PostgreSQL and RabbitMQ
4. **Restrict Ports**: Don't expose all ports publicly
5. **Use Private Networks**: Isolate services from public internet
6. **Enable Authentication**: For Redis (already enabled in this config)
7. **Backup Volumes**: Implement backup strategy
8. **Resource Limits**: Add CPU and memory limits
9. **Monitoring**: Add Prometheus exporters and alerts

## RabbitMQ Configuration

- **Memory High Watermark**: 60% (prevent OOM)
- **Disk Free Limit**: 2GB minimum
- **Erlang Cookie**: Shared secret for clustering (change in production)

## Redis Configuration

- **Max Memory**: 256MB
- **Eviction Policy**: `allkeys-lru` (least recently used)
- **Persistence**: AOF (append-only file) with `everysec` fsync
- **Authentication**: Required (password from `.env`)

## Environment Variables

See `.env.example` for all configurable variables.

**Required**:
- All `*_DB_PASSWORD` variables
- `POSTGRES_ROOT_PASSWORD`
- `RABBITMQ_DEFAULT_PASS`
- `REDIS_PASSWORD`
- `RABBITMQ_ERLANG_COOKIE`
- `MINIO_SECRET_KEY`

**Optional**:
- `POSTGRES_PORT` (host port for PostgreSQL; defaults to `5434` — see `docker-compose.yml`)
- `*_VERSION` variables (defaults to stable versions)

## Development Tips

### Connect pgAdmin

Host: `localhost`  
Port: `5434` (or whatever `POSTGRES_PORT` is set to)  
Username: `bkdash_auth_user` (or any service user)  
Password: from `.env`  
Database: `bkdash_auth` (or any service database)

### Connect Redis CLI

```bash
docker compose exec redis redis-cli -a redis_password_change_me
```

### Export/Import Database

```bash
# Export
docker compose exec postgres pg_dump -U bkdash_auth_user bkdash_auth > backup.sql

# Import
docker compose exec -T postgres psql -U bkdash_auth_user -d bkdash_auth < backup.sql
```

## CI/CD Integration

In CI environments, you can:

```bash
# Start with timeout
timeout 60 docker compose up -d

# Wait for health
docker compose ps --format json | jq -r '.[] | select(.Health != "healthy") | .Name'

# Run tests
npm test

# Cleanup
docker compose down -v
```

## Next Steps

After infrastructure is running:

1. Run Prisma migrations: `npm run db:migrate -- auth`
2. Generate Prisma clients: `npm run prisma:generate`
3. Start a service: `npm run start:dev -- auth`
4. Access health endpoint: `curl http://localhost:3000/health`

---

**Last Updated**: 2026-10-15  
**Infrastructure Version**: M0.4
