# Runbook - the staging stage (P0.9)

Staging is the stage a phone talks to before production: the same images, the
same migrations, a real hostname and TLS, and data that is disposable.

    deploy/k8s/overlays/staging/     the manifests (hostname, TLS, reset, policies)
    scripts/reset-staging.mjs        the nightly database/mailbox/Redis reset
    scripts/seed-staging.mjs         the idempotent STAFF/customer/demo seed
    scripts/check-staging-reset.mjs  the hourly reset watchdog
    scripts/smoke-staging.sh         the walk: every role signs in and acts
    docs/tasks/verification/p0.9-verification.md   what was verified, and how

## 1. What the owner must supply

Nothing below is in this repository, on purpose.

### The hostname

One DNS name that resolves to the staging load balancer (or tunnel), e.g.
`staging.bkdash.app`. Set it in **one place**:

    deploy/k8s/overlays/staging/host.yaml   ->  data.HOST

The overlay pushes that value into the certificate's `dnsNames[0]` and the
HTTP-to-HTTPS redirect's `hostnames[0]`, and the reset CronJob uses it as the
seed email domain. The repository ships `staging.example.invalid` (a reserved,
non-resolving TLD) and CI **fails** if a render still contains it, so an unset
hostname cannot reach a cluster quietly.

### The TLS source

Pick one and set it in the same file:

| case | `TLS_ISSUER` | `TLS_ISSUER_KIND` |
| --- | --- | --- |
| public name, cluster can answer a DNS-01/HTTP-01 challenge | your ACME issuer, e.g. `letsencrypt-prod` | `ClusterIssuer` |
| internal CA | your CA issuer name | `ClusterIssuer` or `Issuer` |
| TLS terminates before the cluster (tunnel, cloud load balancer) | - | - |

For the third case, delete the `Certificate` and the Gateway's `https`
listener: the tunnel already presents the certificate, and a second one inside
the cluster would be signed by nobody the browser trusts. That is a two-line
patch, documented here rather than pre-written, because which case you are in
changes the manifests.

### The secrets

Three Secrets must exist in namespace **`bkdash-staging`** before the first
deploy. They are created by your secret store, never by this repository, and CI
asserts the rendered staging output contains **no** `Secret`. A fourth,
`bkdash-firebase`, is optional and only enables push notifications.

**`bkdash-db`** - PostgreSQL bootstrap and per-service credentials:

| key | purpose |
| --- | --- |
| `POSTGRES_ROOT_PASSWORD` | the superuser the StatefulSet bootstraps with |
| `<SVC>_DB_NAME`, `<SVC>_DB_USER`, `<SVC>_DB_PASSWORD` | one triple per service: `AUTH`, `INVENTORY`, `PROCUREMENT`, `PRODUCTION`, `SALES`, `HR`, `FINANCE`, `NOTIFICATION` |

Twenty-five keys (1 + 8 x 3). The services compose `DATABASE_URL` from their own
triple, so a password rotates in one place.

**`bkdash-infra`** - the cache and the broker:

| key | purpose |
| --- | --- |
| `RABBITMQ_DEFAULT_USER`, `RABBITMQ_DEFAULT_PASS` | broker credentials |
| `RABBITMQ_ERLANG_COOKIE` | cluster cookie; changing it orphans persisted node data |
| `REDIS_PASSWORD` | cache password |
| `STAGING_ALERT_WEBHOOK_URL` | optional JSON webhook for the reset watchdog; without it the failed watchdog Job is the signal |

**`bkdash-auth`** - the token keys and the OTP pepper:

| key | purpose |
| --- | --- |
| `AUTH_OTP_PEPPER` | hashes OTPs; rotation invalidates codes in flight (see `rotate-otp-pepper.md`) |
| `AUTH_JWT_PRIVATE_KEY` | base64 of an RSA PEM - **auth only** |
| `AUTH_JWT_PUBLIC_KEY` | base64 of the public PEM - every verifier |
| `AUTH_JWT_KID`, `AUTH_JWT_ISSUER` | the key id and issuer claim |
| `BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_PHONE`, `BOOTSTRAP_ADMIN_NAME` | the one account the auth migration seeds |

Generate the key pair, never reuse the development one:

    openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 | base64 -w0   # private
    openssl pkey -pubout -in private.pem | base64 -w0                          # public

**`bkdash-firebase`** — optional, only when push notifications are enabled:

| key | purpose |
| --- | --- |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | the Firebase Admin service-account JSON (raw or base64); its `project_id` selects the project |

The notification Deployment reads the key with `secretKeyRef.optional: true`,
so a stage without this Secret boots with push off. Create it from the file
downloaded in the Firebase console (Project settings → Service accounts) and
never commit that file:

    kubectl -n bkdash-staging create secret generic bkdash-firebase \
      --from-file=FIREBASE_SERVICE_ACCOUNT_JSON=firebase-adminsdk.json

### The login mailbox

The reset seed and the smoke both need login codes. Staging should run a
Mailpit (or any SMTP-to-HTTP capture) and point the notification service at it:
then the code travels the real delivery path and `STAGING_MAILBOX_URL` reads it.
If your mail provider exposes no API, the alternative is a guarded staging-only
endpoint (`STAGING_OTP_SUPPORT_URL`) - that endpoint does not exist yet; adding
it is a small auth change, and it must be impossible to enable outside staging.

### The seeded accounts

`scripts/seed-staging.mjs` signs in as the ADMIN (OTP from the mailbox) and
creates the rest; it re-reads every account, so a rerun patches the same rows.

| account | email on a stage with `HOST=staging.example.com` | state |
| --- | --- | --- |
| ADMIN | `BOOTSTRAP_ADMIN_EMAIL` | seeded by the auth migration |
| STAFF sales | `staging.staff.sales@staging.example.com` | ACTIVE, first OTP |
| STAFF warehouse | `staging.staff.warehouse@...` | ACTIVE, first OTP |
| STAFF production | `staging.staff.production@...` | ACTIVE, first OTP |
| STAFF HR/payroll | `staging.staff.hr@...` | ACTIVE, first OTP |
| STAFF finance | `staging.staff.finance@...` | ACTIVE, first OTP |
| CUSTOMER pending | `staging.customer.pending@...` | PENDING_APPROVAL |
| CUSTOMER active | `staging.customer.active@...` | ACTIVE |
| CUSTOMER blocked | `staging.customer.blocked@...` | BLOCKED |
| disposable CUSTOMER | `staging.customer.disposable@...` | ACTIVE; deleted by the smoke |

The five STAFF accounts are **permission sets**, not five product roles:

| key | permissions |
| --- | --- |
| sales | `sales:read/write/confirm/pay/void/override-credit/override-price` |
| warehouse | `inventory:read/write/adjust`, `procurement:read/write/pay` |
| production | `production:read/write`, `inventory:read` |
| hr | `hr:read/write`, `payroll:approve/pay` |
| finance | `finance:read/write`, `rates:write`, `reports:read`, `costs:read` |

The seed also imports `scripts/go-live-samples` unless `STAGING_GO_LIVE=0`.

## 2. Deploy

    # 1. point the stage at your values and images
    $EDITOR deploy/k8s/overlays/staging/host.yaml
    kubectl kustomize deploy/k8s/overlays/staging > /tmp/staging.yaml
    kubeconform -strict -ignore-missing-schemas -summary < /tmp/staging.yaml

    # 2. the schema Jobs first: kustomize has no ordering, so apply them by kind
    kubectl apply -f /tmp/staging.yaml
    kubectl -n bkdash-staging wait --for=condition=complete --timeout=10m job -l app.kubernetes.io/part-of=bkdash

    # 3. then the workloads
    kubectl -n bkdash-staging rollout status deploy/gateway --timeout=5m

    # 4. the walk (all ten accounts are created by the seed)
    STAGING_BASE_URL=https://<host> STAGING_MAILBOX_URL=... \
    ADMIN_EMAIL=... \
    SALES_EMAIL=staging.staff.sales@<host> \
    WAREHOUSE_EMAIL=staging.staff.warehouse@<host> \
    PRODUCTION_EMAIL=staging.staff.production@<host> \
    HR_EMAIL=staging.staff.hr@<host> \
    FINANCE_EMAIL=staging.staff.finance@<host> \
    PENDING_CUSTOMER_EMAIL=staging.customer.pending@<host> \
    ACTIVE_CUSTOMER_EMAIL=staging.customer.active@<host> \
    BLOCKED_CUSTOMER_EMAIL=staging.customer.blocked@<host> \
    DISPOSABLE_EMAIL=staging.customer.disposable@<host> \
      bash scripts/smoke-staging.sh

A green smoke means: TLS on the real host, `/v1/config`, ADMIN and the five
STAFF permission sets (each with one allowed and one refused call), the
pending/active/blocked customer matrix and `/v1/auth/me`, the active customer's
catalog + order + cancel, pending/blocked ordering refused with
`409 customer_inactive`, the scoped-404 rule, and disposable-account deletion.

## 3. Reset the data

Staging data is disposable; the reset is the point of the stage.

The `staging-reset` CronJob in `deploy/k8s/overlays/staging/maintenance.yaml`
runs at **02:00 UTC** every day:

1. `FLUSHALL` on Redis (sessions, grants, idempotency keys, rate limits);
2. `DELETE /api/v1/messages` on Mailpit (a stale OTP must not survive);
3. terminate backends and `DROP DATABASE ... WITH (FORCE)` for the eight
   service databases, recreate them with the same owner, and revoke `PUBLIC`
   `CONNECT` exactly as the bootstrap script does;
4. replay `prisma-loop migrate-deploy` for the eight services and `db-seed` for
   auth, finance, inventory and sales;
5. run `scripts/seed-staging.mjs` (accounts, customer states, go-live samples);
6. write `staging:reset:last-success` to Redis.

On a caught failure it writes `staging:reset:last-failure` with the reason and
exits 1. It refuses to run without `STAGING_RESET_CONFIRM=bkdash-staging` and
refuses `NODE_ENV=production`; only the staging CronJob sets that confirmation.

The `staging-reset-watchdog` CronJob runs at **:30 every hour**. It fails (and
POSTs to `STAGING_ALERT_WEBHOOK_URL`, when configured) if the last failure is
newer than the last success, if no success exists, or if the last success is
older than 25 hours. The failed watchdog Job in `bkdash-staging` is the
always-available signal; set `STAGING_ALERT_WEBHOOK_URL` in `bkdash-infra` to
push it (the opt-in Prometheus/Alertmanager stack is documented in
`docs/runbooks/alerting.md`).

Manual run:

    kubectl -n bkdash-staging create job --from=cronjob/staging-reset staging-reset-manual
    kubectl -n bkdash-staging wait --for=condition=complete --timeout=40m job/staging-reset-manual
    kubectl -n bkdash-staging logs job/staging-reset-manual
    kubectl -n bkdash-staging create job --from=cronjob/staging-reset-watchdog staging-watchdog-manual
    kubectl -n bkdash-staging logs job/staging-watchdog-manual

The writers can stay up: `FORCE` terminates their pools and Prisma reconnects;
a brief 5xx window at 02:00 is acceptable for a staging stage. Scale the writers
down first only if you need a completely quiet window.

A `DELETE /me` is still refused with `balance_not_zero`; the reset must not work
around a rule the product enforces. The database reset is the supported way to
discard a customer with a balance.

## 4. Retrieve a login code

Preferred: open the staging mailbox (Mailpit's web UI) and read the six-digit
code - exactly what the reset seed and the smoke read through
`STAGING_MAILBOX_URL`.

If the notification path is broken, that is the finding: fix it rather than
bypassing it. A "read the last OTP" endpoint would hide the failure the smoke
exists to catch, so it is opt-in only.

## 5. Seed the test accounts

The nightly reset runs the seed automatically. To run it without dropping data,
run `scripts/seed-staging.mjs` with the same environment the CronJob uses
(`STAGING_BASE_URL`, `STAGING_MAILBOX_URL`, `STAGING_SEED_DOMAIN`,
`STAGING_SEED_PHONE_BASE`, `BOOTSTRAP_ADMIN_EMAIL`, `BASE_CURRENCY`,
`SECONDARY_CURRENCY`, and the `bkdash-*` secret values). Set `STAGING_SEED=0` on
the reset to skip it, and `STAGING_GO_LIVE=0` on the seed to skip the samples.

The seed is idempotent: it finds users/customers by email, patches permissions
and status, and reads every result back. The first successful OTP moves a
created STAFF account from PENDING to ACTIVE, which is also the proof the
permission set is live.

## 6. Rotate the secrets

| secret | how | effect |
| --- | --- | --- |
| `<SVC>_DB_PASSWORD` | change in the store, roll that Deployment, then the role's password in PostgreSQL | that service's connections restart once |
| `REDIS_PASSWORD` | change, roll every service that reads it | sessions/caches are not lost; Redis re-authenticates on reconnect |
| `RABBITMQ_DEFAULT_PASS` | change **and** the broker's user, then roll | a mismatch means every publisher fails loudly, which is the safe failure |
| `AUTH_JWT_*` | generate a new pair, set it, roll auth **and** every verifier | every issued token stops verifying: run it as a staged sign-out |
| `AUTH_OTP_PEPPER` | see `docs/runbooks/rotate-otp-pepper.md` | codes in flight stop working for at most one TTL |

Rotate `AUTH_JWT_*` and `AUTH_OTP_PEPPER` in that order during a window, then
re-run the smoke; the smoke signing in again is the proof the new keys work.

## 7. Roll back

    kubectl -n bkdash-staging rollout undo deploy/gateway
    # or re-render the previous digest set and apply it
    kubectl apply -f /tmp/staging-previous.yaml

A migration is **not** rolled back by a Deployment undo: schema changes are
forward-only. If a release's migration is the problem, restore the database from
the backup CronJob's output and deploy the previous digest set.

## 8. Known limitations

- **One replica per service.** A node drain takes staging down for a minute;
  there are no PDBs or HPAs here, and that is deliberate (a one-pod budget
  documents a lie).
- **Alerting.** The reset watchdog Job and its optional webhook are the
  staging reset alert path. Prometheus alert rules and Alertmanager live in
  `deploy/k8s/base/observability` (opt-in, `docs/runbooks/alerting.md`).
- **Staging smoke in CI.** `.github/workflows/staging-smoke.yml` runs the same
  walk nightly after the reset and on `workflow_dispatch` when the staging
  repository secrets are set; without `STAGING_BASE_URL` it skips with a notice.
- **The overlay's hostname is still a placeholder.** Until `host.yaml` names a
  real host, a render is valid but not deployable, and the CI manifests job is
  expected to fail on `staging.example.invalid` - by design.
- **The nightly reset is destructive.** It is staging-only; the confirmation
  string and the `NODE_ENV=production` refusal are the guardrails, not a
  substitute for checking the kube context.
