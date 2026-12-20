# bkdash

This is the README for running bkdash from a fresh checkout on a clean machine
and reaching the login flow and one invoice within a couple of hours.

This README is the verification target for docs/tasks/m7.md M7.7: following it
on a clean machine (or by another person) should reach the login flow and an
invoice within two hours. Anything that blocks that path is a documentation bug
and should be recorded here or in the relevant runbook.

## What this document covers

- getting the code;
- getting the prerequisites;
- running the platform locally;
- signing in;
- creating a customer and one confirmed invoice (the minimal "invoice" path).

It does not aim to teach the whole system. For the full shape, see
`docs/architecture.md`. For operational incidents, see `docs/runbooks/`.

## Prerequisites

You need, at minimum:

- **Node.js 24 LTS** — check `.nvmrc` for the exact version. Install via `nvm install` or download from nodejs.org.
- **Docker** (version 24+ recommended) — for local PostgreSQL, RabbitMQ, Redis, and Mailpit.
- **npm** (comes with Node) — the project uses `package-lock.json`, so `npm ci` is required.
- **kind** (optional, for Kubernetes verification) — version 0.20+ if you want to run the platform on a local cluster instead of Compose.
- **kubectl** (optional, if using kind) — version 1.28+ matching your kind cluster.

If any of these is missing, install it before proceeding. On macOS: `brew install node docker kind kubectl`. On Ubuntu: use the official Docker and Node install guides.

**Minimum disk space**: 10 GB free (for Docker images, node_modules, and database volumes).

**Minimum RAM**: 8 GB (16 GB recommended for running the full platform locally).

## Getting the code

1. Clone the repository:
   ```bash
   git clone https://github.com/your-org/bkdash.git
   cd bkdash
   ```

2. Check out the branch you want to run. For a clean verification, use `main`:
   ```bash
   git checkout main
   ```

3. Install dependencies:
   ```bash
   npm ci
   ```
   
   **Important**: Use `npm ci`, not `npm install`. `npm ci` installs exactly what `package-lock.json` specifies and is faster for a clean install.

If `npm ci` fails, check:
- Node version matches `.nvmrc` (`node --version` should show v24.x.x).
- No stale `node_modules/` from a previous install (`rm -rf node_modules` and retry).
- Network access to npm registry (corporate proxy may block).

If the error persists, record the exact error message and the Node version.

## Configuring secrets and env

bkdash keeps secrets out of the repository. For **local development with Docker Compose**, the platform provides default development credentials in `deploy/compose/.env.example`.

1. Copy the example env file:
   ```bash
   cp deploy/compose/.env.example deploy/compose/.env
   ```

2. The defaults are safe for local use:
   - Postgres: `postgres:postgres@localhost:5432`
   - RabbitMQ: `guest:guest@localhost:5672`
   - Redis: `localhost:6379` (no password)
   - Mailpit: `localhost:8025` (web UI), `localhost:1025` (SMTP)

3. Auth keys: The repo includes **development-only** RSA key pairs in `apps/auth/keys/` (private.pem, public.pem). These are **not secret** (they're in the repo) and must never be used in production. For production, generate real keys and mount them as Kubernetes Secrets (see `docs/runbooks/rotate-jwt-keys.md`).

**For Kubernetes (kind)**, secrets are created by `scripts/k8s-up.sh` from the same defaults. No manual configuration needed for a first run.

**Production**: Follow `docs/runbooks/rotate-jwt-keys.md` and `docs/runbooks/rotate-database-passwords.md` to generate and rotate real secrets before go-live.

## Running locally

There are two local paths. Choose one:

### Path 1: Docker Compose (simpler, recommended for first run)

1. Start the infrastructure (Postgres, RabbitMQ, Redis, Mailpit):
   ```bash
   npm run infra:up
   ```
   
   This runs `docker compose up -d` for the supporting services. Wait 10 seconds for Postgres to be ready.

2. Run database migrations for each service:
   ```bash
   npm run db:migrate -- auth
   npm run db:migrate -- inventory
   npm run db:migrate -- procurement
   npm run db:migrate -- production
   npm run db:migrate -- sales
   npm run db:migrate -- hr
   npm run db:migrate -- finance
   npm run db:migrate -- notification
   ```
   
   Each command creates the service's database (`bkdash_auth`, `bkdash_inventory`, etc.) and runs Prisma migrations.

3. Start the services (in separate terminals or use a process manager like `pm2` or `tmux`):
   ```bash
   # Terminal 1: Auth service
   cd apps/auth && npm run start:dev
   
   # Terminal 2: Inventory service
   cd apps/inventory && npm run start:dev
   
   # (Repeat for procurement, production, sales, hr, finance, notification)
   
   # Terminal N: Gateway (last, depends on auth; run from the repo root)
   npm run dev
   ```
   
   The gateway listens on `http://localhost:3000` by default. If another service is already using port 3000, set `PORT=3001` before starting the gateway.

4. Verify the platform is up:
   ```bash
   curl http://localhost:3000/health/live
   # Should return: {"status":"ok"}
   ```

**To stop**: `npm run infra:down` stops Docker containers. `Ctrl+C` in each service terminal stops the services.

### Path 2: Kubernetes (kind)

1. Create a kind cluster and deploy the platform:
   ```bash
   npm run k8s:up
   ```
   
   This runs `scripts/k8s-up.sh`, which:
   - Creates a kind cluster named `bkdash`
   - Installs Envoy Gateway
   - Deploys Postgres, RabbitMQ, Redis, Mailpit
   - Builds and loads service images
   - Deploys all services
   - Runs migrations via Kubernetes Jobs
   - Port-forwards the gateway to `http://localhost:8080`

2. The script ends with:
   ```
   Platform is ready.
   Gateway: http://localhost:8080
   Mailpit: http://localhost:8025
   ```

3. Verify:
   ```bash
   curl http://localhost:8080/health/live
   # Should return: {"status":"ok"}
   ```

**To stop**: `npm run k8s:down` deletes the kind cluster.

**Which path to choose**:
- **Compose**: Faster iteration (edit code, restart one service). Logs in terminal. Easier to debug one service.
- **kind**: Closer to production shape. Tests Kubernetes manifests. Required for testing HPA, network policies, and Gateway API routes.

For a first "login + invoice" verification, **use Compose**.

## Boot order

The platform has dependencies. A typical local boot order is:

1. the broker/Redis/DB dependencies the services need;
2. the backend services in an order that respects their dependencies;
3. the gateway last, because it depends on auth and the shared runtime stores.

If the project has a documented boot command (for example a docker-compose, a
Make target, or a `k8s` dev overlay), use it. If it does not, record the order
you used and note that it should be documented.

## Signing in

The login flow uses **OTP (one-time password) sent via email**. For local dev, emails go to **Mailpit** (not a real mail server).

### Step-by-step login

1. **Request an OTP** for the admin account:
   ```bash
   curl -X POST http://localhost:3000/v1/auth/otp/request \
     -H 'Content-Type: application/json' \
     -d '{"email":"admin@bkdash.local"}'
   ```
   
   Response: `202 Accepted` (the OTP request is rate-limited; if you request too fast, you'll get `429 Too Many Requests`).

2. **Read the OTP from Mailpit**:
   - Open Mailpit in your browser: `http://localhost:8025`
   - Find the latest email to `admin@bkdash.local`
   - The email subject is "Your login code"
   - The body contains a 6-digit code, e.g., `123456`

3. **Verify the OTP**:
   ```bash
   curl -X POST http://localhost:3000/v1/auth/otp/verify \
     -H 'Content-Type: application/json' \
     -d '{"email":"admin@bkdash.local","code":"123456"}'
   ```
   
   Response: `200 OK` with a JSON body:
   ```json
   {
     "accessToken": "eyJhbGc...",
     "refreshToken": "opaque-string",
     "expiresIn": 900
   }
   ```
   
   Save the `accessToken` for the next steps.

4. **Use the access token** in subsequent requests:
   ```bash
   export ACCESS_TOKEN="eyJhbGc..."
   curl http://localhost:3000/v1/me \
     -H "Authorization: Bearer $ACCESS_TOKEN"
   ```
   
   Response: `200 OK` with the user's profile (email, roles, permissions).

### Troubleshooting

- **No email in Mailpit**: Check that the notification service is running and that Mailpit is reachable at `localhost:1025` (SMTP port).
- **429 Too Many Requests**: Wait 61 seconds (the OTP request damper) and retry.
- **401 Invalid token**: The access token expired (15 minutes). Request a new OTP or use the refresh token (`POST /v1/auth/refresh` with `{"refreshToken":"..."}`).

For the Flutter app, the contract for these routes is in `docs/openapi/openapi.json` and conventions in `docs/api/openapi.md`.

## Creating a customer

To issue an invoice, you need a customer first.

1. **Create a customer**:
   ```bash
   curl -X POST http://localhost:3000/v1/customers \
     -H "Authorization: Bearer $ACCESS_TOKEN" \
     -H 'Content-Type: application/json' \
     -d '{
       "code": "C-TEST-001",
       "type": "WHOLESALE",
       "name": "Test Customer",
       "phone": "+963991234567",
       "city": "Damascus",
       "paymentTermsDays": 30,
       "creditLimitBase": "1000000"
     }'
   ```
   
   Response: `201 Created` with the customer object:
   ```json
   {
     "customer": {
       "customerId": "uuid-here",
       "code": "C-TEST-001",
       "type": "WHOLESALE",
       "name": "Test Customer",
       ...
     }
   }
   ```
   
   Save the `customerId` for the invoice.

2. **Verify the customer exists**:
   ```bash
   curl http://localhost:3000/v1/customers?search=C-TEST-001 \
     -H "Authorization: Bearer $ACCESS_TOKEN"
   ```
   
   Response: `200 OK` with a list containing your customer.

**Notes**:
- `type` must be `WHOLESALE`, `RETAIL`, or `WALK_IN`.
- `phone` must be E.164 format (starts with `+`, digits only after that).
- `creditLimitBase` is in the base currency (SYP by default) as an integer string (no decimals for the smallest unit, e.g., "1000000" = 1,000,000 SYP).

If customer creation fails, read the error `reason` field. Common reasons:
- `duplicate_code`: A customer with that code already exists.
- `duplicate_phone`: That phone number is already registered.
- `body_validation`: A required field is missing or invalid.

## Creating and confirming one invoice

The minimal "invoice" path is:

1. **Create a DRAFT invoice**:
   ```bash
   curl -X POST http://localhost:3000/v1/invoices \
     -H "Authorization: Bearer $ACCESS_TOKEN" \
     -H 'Content-Type: application/json' \
     -d '{
       "customerId": "uuid-from-customer-creation",
       "currency": "SYP",
       "deliveryMethod": "PICKUP",
       "lines": [
         {
           "itemId": "uuid-of-an-existing-item",
           "quantity": "10",
           "unitPrice": "50000"
         }
       ]
     }'
   ```
   
   Response: `201 Created` with:
   ```json
   {
     "invoice": {
       "invoiceId": "uuid-here",
       "referenceNumber": "INV-00001",
       "status": "DRAFT",
       "total": "500000",
       ...
     }
   }
   ```
   
   Save the `invoiceId`.

2. **Confirm the invoice**:
   ```bash
   curl -X POST http://localhost:3000/v1/invoices/{invoiceId}/confirm \
     -H "Authorization: Bearer $ACCESS_TOKEN" \
     -H 'Content-Type: application/json' \
     -H 'Idempotency-Key: my-unique-key-12345' \
     -d '{}'
   ```
   
   The `Idempotency-Key` header is **required** (minimum 8 characters). It ensures that if you retry the request, the invoice is confirmed only once.
   
   Response: `200 OK` if confirmed immediately, or the invoice moves to `CONFIRMING` status while inventory checks stock availability.

3. **Check the invoice status**:
   ```bash
   curl http://localhost:3000/v1/invoices/{invoiceId} \
     -H "Authorization: Bearer $ACCESS_TOKEN"
   ```
   
   The `status` field shows:
   - `CONFIRMED`: Invoice is confirmed, stock consumed, customer debt recorded.
   - `CONFIRMING`: Waiting for inventory service to respond (saga in progress).
   - `FAILED`: Inventory rejected (insufficient stock, item not found, etc.). The `failureReason` field explains why.

**If the invoice gets stuck in CONFIRMING** (more than 10 seconds), see `docs/runbooks/invoice-stuck-confirming.md` for diagnosis and recovery steps.

**Common refusal reasons**:
- `no_price_list`: Customer has no price list assigned, and no default price list exists.
- `item_not_found`: An item in the lines does not exist.
- `credit_limit_exceeded`: Customer's unpaid invoices + this invoice exceed their credit limit.
- `insufficient_stock`: Inventory service rejected due to insufficient stock (and `item.allowNegative` is false).

If confirmation is refused, read the `reason` code from the error response. Fix the cause (assign a price list, check item existence, increase credit limit, adjust stock), then create a new invoice. Do not force the status by editing the database.

## What "success" looks like

For a **two-hour verification from zero to one invoice**, success is:

1. ✅ The platform boots locally (Compose or kind) using the documented commands.
2. ✅ You can sign in (request OTP → read from Mailpit → verify → get access token).
3. ✅ You can create a customer (POST /v1/customers → 201 Created).
4. ✅ You can create and confirm one invoice (POST /v1/invoices → POST /v1/invoices/{id}/confirm → status CONFIRMED or you understand why it's FAILED).

If you cannot reach that point within two hours, the README is incomplete. Record what stopped you and either fix the docs or note the blocker.

**Time budget breakdown**:
- Prerequisites and clone: 15 minutes
- `npm ci`: 5 minutes
- Start infrastructure and migrate: 10 minutes
- Start services: 5 minutes
- Login flow (request OTP, verify): 5 minutes
- Create customer: 2 minutes
- Create and confirm invoice: 5 minutes
- Troubleshooting buffer: 73 minutes

If a step takes significantly longer, that's a documentation or tooling issue.

## If something blocks you

Record:

- what you were trying to do;
- what you expected;
- what actually happened;
- the exact error or log line;
- what you tried.

Do not silently work around a blocker in a way that only you know. The README
should work for the next person.

## Related

- `docs/architecture.md`
- `docs/api/openapi.md`
- `docs/openapi/openapi.json`
- `docs/runbooks/`
