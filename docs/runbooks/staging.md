# Runbook — the staging stage (P0.9)

Staging is the stage a phone talks to before production: the same images, the
same migrations, a real hostname and TLS, and data that is disposable.

    deploy/k8s/overlays/staging/     the manifests (hostname, TLS, budgets)
    scripts/smoke-staging.sh         the walk: every role signs in and acts
    docs/tasks/verification/p0.9-verification.md   what was verified, and how

## 1. What the owner must supply

Nothing below is in this repository, on purpose.

### The hostname

One DNS name that resolves to the staging load balancer (or tunnel), e.g.
`staging.bkdash.app`. Set it in **one place**:

    deploy/k8s/overlays/staging/host.yaml   →  data.HOST

The overlay pushes that value into the certificate's `dnsNames[0]` and the
HTTP→HTTPS redirect's `hostnames[0]`. The repository ships
`staging.example.invalid` (a reserved, non-resolving TLD) and CI **fails** if a
render still contains it, so an unset hostname cannot reach a cluster quietly.

### The TLS source

Pick one and set it in the same file:

| case | `TLS_ISSUER` | `TLS_ISSUER_KIND` |
| --- | --- | --- |
| public name, cluster can answer a DNS-01/HTTP-01 challenge | your ACME issuer, e.g. `letsencrypt-prod` | `ClusterIssuer` |
| internal CA | your CA issuer name | `ClusterIssuer` or `Issuer` |
| TLS terminates before the cluster (tunnel, cloud load balancer) | — | — |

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

**`bkdash-db`** — PostgreSQL bootstrap and per-service credentials:

| key | purpose |
| --- | --- |
| `POSTGRES_ROOT_PASSWORD` | the superuser the StatefulSet bootstraps with |
| `<SVC>_DB_NAME`, `<SVC>_DB_USER`, `<SVC>_DB_PASSWORD` | one triple per service: `AUTH`, `INVENTORY`, `PROCUREMENT`, `PRODUCTION`, `SALES`, `HR`, `FINANCE`, `NOTIFICATION` |

Twenty-five keys (1 + 8×3). The services compose `DATABASE_URL` from their own
triple, so a password rotates in one place.

**`bkdash-infra`** — the cache and the broker:

| key | purpose |
| --- | --- |
| `RABBITMQ_DEFAULT_USER`, `RABBITMQ_DEFAULT_PASS` | broker credentials |
| `RABBITMQ_ERLANG_COOKIE` | cluster cookie; changing it orphans persisted node data |
| `REDIS_PASSWORD` | cache password |

**`bkdash-auth`** — the token keys and the OTP pepper:

| key | purpose |
| --- | --- |
| `AUTH_OTP_PEPPER` | hashes OTPs; rotation invalidates codes in flight (see `rotate-otp-pepper.md`) |
| `AUTH_JWT_PRIVATE_KEY` | base64 of an RSA PEM — **auth only** |
| `AUTH_JWT_PUBLIC_KEY` | base64 of the public PEM — every verifier |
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

The smoke needs the login code. Staging should run a Mailpit (or any
SMTP→HTTP capture) and point the notification service at it: then the code
travels the real delivery path and `STAGING_MAILBOX_URL` reads it. If your mail
provider exposes no API, the alternative is a guarded staging-only endpoint
(`STAGING_OTP_SUPPORT_URL`) — that endpoint does not exist yet; adding it is a
small auth change, and it must be impossible to enable outside staging.

### The four accounts

| role | how it exists |
| --- | --- |
| ADMIN | seeded by the auth migration from `BOOTSTRAP_ADMIN_*` |
| STAFF | created once by the ADMIN (`POST /v1/users`) |
| CUSTOMER | self-registers (`POST /v1/auth/register`), approved by the ADMIN |
| disposable CUSTOMER | a second registration, used only by the smoke's deletion step |

The last three are **not** seeded by a Job today: creating them needs a login,
and a login needs an OTP. The [seed procedure](#5-seed-the-test-accounts) below
does it once by hand; the nightly reset re-seeds only what a script can.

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

    # 4. the walk
    STAGING_BASE_URL=https://<host> STAGING_MAILBOX_URL=... \
    ADMIN_EMAIL=... STAFF_EMAIL=... CUSTOMER_EMAIL=... DISPOSABLE_EMAIL=... \
      bash scripts/smoke-staging.sh

A green smoke means: TLS on the real host, `/v1/config`, ADMIN and STAFF
sign-in, CUSTOMER catalog + order + cancel, the scoped-404 rule, and account
deletion — over HTTPS, against the deployed images.

## 3. Reset the data

Staging data is disposable; the reset is the point of the stage. Order:

1. scale the writers down: `kubectl -n bkdash-staging scale deploy --all --replicas=0`
2. re-run the migration Jobs (they are idempotent seeds, not `migrate reset`):
   `kubectl -n bkdash-staging delete job -l app.kubernetes.io/part-of=bkdash and re-apply`
3. if a walk left a customer with a balance, delete that customer's rows or
   drop the sales database and re-migrate — a **`DELETE /me` is refused** with
   `balance_not_zero`, and the reset must not work around a rule the product
   enforces
4. scale back up and re-run the smoke

The nightly CronJob that automates steps 1–3 is **not written**: it needs a
decided reset script and a place to run it (this cluster or your CI). Until it
exists, the reset is this manual sequence, and it is the owner's call whether a
nightly window is acceptable.

## 4. Retrieve a login code

Preferred: open the staging mailbox (Mailpit's web UI) and read the six-digit
code — exactly what the smoke reads through `STAGING_MAILBOX_URL`.

If the notification path is broken, that is the finding: fix it rather than
bypassing it. A "read the last OTP" endpoint would hide the failure the smoke
exists to catch, so it is opt-in only.

## 5. Seed the test accounts

Once per stage (registration is idempotent on the email):

    # ADMIN: sign in through the mailbox, then
    curl -X POST "$BASE/v1/users" -H "authorization: Bearer $ADMIN_TOKEN" \
      -H 'content-type: application/json' \
      -d '{"email":"staff@<host>","fullName":"Staging Staff","phone":"+9647700000101","role":"STAFF"}'

    # CUSTOMER and the disposable one: self-register, then approve as ADMIN
    curl -X POST "$BASE/v1/auth/register" -H 'content-type: application/json' \
      -d '{"email":"customer@<host>","fullName":"Staging Customer","phone":"+9647700000102"}'
    curl -X POST "$BASE/v1/sales/customers/<customerId>/approve" ...

The STAFF account is created without a password: it signs in with an OTP like
everyone else, which is why the smoke can sign in as each role with no password
anywhere.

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
- **No seeded STAFF/CUSTOMER accounts in code.** The owner runs section 5 once.
- **No nightly reset Job.** Section 3 is manual until it exists.
- **No staging smoke in CI.** It needs the host, the accounts and the mailbox;
  the CI check validates the render, not the stage.
- **The overlay's hostname is a placeholder.** Until `host.yaml` names a real
  host, a render is valid but not deployable — by design.
