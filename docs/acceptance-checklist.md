# Final acceptance and readiness checklist (M7.8)

This checklist is the operational complement to `scripts/acceptance.sh`. The
script is the machine check; this file is the human judgment around it, and it
records what has actually been done — not what should be done.

**Last updated:** 2026-12-23, contract counts refreshed. The acceptance evidence
is still the 2026-11-28 walk on kind (55 checks, exit 0), wired into CI as
step 5/5 of `deploy-smoke.yml`.

Legend: `[x]` verified, with the evidence that verified it. `[ ]` **Open** — not
done; the item says what evidence would close it and how to produce it. An open
item is a recorded fact, not a blank box.

## Status at a glance

| Area | State |
|---|---|
| Acceptance scenario | **Verified** on kind, 55 checks (re-run on a busy day) |
| Acceptance in CI | **Wired** (step 5/5); first CI run still pending |
| Secrets outside the repo | **Verified** (ignore rules, example-only files) |
| Secret rotation walked | **Open** |
| Backup / restore | **Open** — procedure written, never executed |
| DLQ drill | **Open** — runbook written, never exercised |
| Retention policy | **Partial** — job and policy written; owner sign-off open |
| Permission review | **Partial** — public surface verified, role review open |
| Test data separation | **Verified** |
| Observability of the walk's paths | **Partial** |
| Second-person review | **Open** |

---

## 1) Acceptance scenario

Proof run (local kind cluster, image built from this commit):

```bash
GATEWAY_URL=http://localhost:8080/v1 AUTH_EMAIL=admin@bkdash.local \
  bash scripts/mailpit-forward.sh bash scripts/acceptance.sh
# [acceptance] Acceptance PASSED: 55 checks, run 195738 at 2026-11-28T19:57:38Z
```

- [x] **It runs from scratch and exits 0.** The script creates every object it
      needs through the API — category, raw item, finished good (with its tank
      spec), supplier, price list, customer, two accounts, BOM, worker — and
      uses the UUIDs the API returns. No fixture and no pre-existing record is
      assumed.
- [x] **Purchases in two currencies.** USD 100 @ 5 at fxRate 15,000 and SYP 200
      @ 1,000, each created then confirmed into stock; the balance settles to
      300 units and the walk waits for it.
- [x] **Production.** A BOM is created and activated, then a run of 50 units is
      created, started and completed; the walk waits for `inventoryStatus` to
      reach `APPLIED` (the stock move is event-driven).
- [x] **Credit sale.** 10 × 50,000 SYP, priced from the customer's price list
      rather than the body, confirmed with an Idempotency-Key; total asserted.
- [x] **Payments in two currencies.** 200,000 SYP cash and 20 USD at 15,000
      settling 300,000 SYP; the customer statement closes at 0.
- [x] **Return.** 2 units back to stock against an invoice line; `returnedQty`
      asserted on the invoice afterwards.
- [x] **Wages.** A worker and a BONUS adjustment (50,000 SYP, paid from the cash
      account).
- [x] **Expense.** 100,000 SYP against a seeded expense category
      (`apps/finance/prisma/migrations/*_init` seeds RENT, UTILITIES, …).
- [x] **Currency exchange.** 1,500,000 SYP into the USD account at 15,000;
      `toAmount` asserted as 100 USD.
- [x] **Reports.** Profit and loss and cash flow answer 200 and carry their
      fields; revenue, returns and expenses are asserted as **deltas** against a
      baseline read before the walk wrote anything.
- [x] **Reproducible.** Codes carry a per-run suffix and money assertions are
      deltas, so a second run on the same business day is meaningful. Proved by
      the passing run itself: the report already held a previous run's invoice
      and expense (revenue 1,000,000 before the delta) and the deltas matched.
- [x] **Wired into CI.** Step `5/5 — the acceptance gate` in
      `.github/workflows/deploy-smoke.yml` runs the same command on every pull
      request, after m5 (whose profit-and-loss table needs a quiet day) and
      before the load scenarios, with `jq` installed if absent and the report
      uploaded when it fails.

**Deviations from the original reference, recorded rather than hidden:**

- [ ] **Open — production with two outputs.** The reference scenario had two
      output lines in one run. The contract takes `outputs: [{bomId, goodQty}]`,
      one line per BOM, so two outputs need two BOMs and two runs. Written as a
      single-output run. *To close:* add a second BOM for a second finished good
      and a second run to the walk, or accept one-output coverage explicitly.
- [ ] **Open — advance as its own scenario step.** The old reference had an
      "advance against future sales" transfer; the contract has no
      customer-advance route (customer credit is recorded through payments and
      the statement). The walk covers the account-to-account transfer instead.
      *To close:* decide whether a customer advance is a product requirement; if
      it is, it is missing functionality, not missing coverage.
- [ ] **Open — payroll period run, tank-cost, fuel and output reports.** The walk
      asserts profit and loss and cash flow only. *To close:* add assertions for
      the remaining report routes, or record why they are out of scope for the
      gate.
- [ ] **Open — the first run on a virgin cluster.** The verified run was a
      re-run on a cluster that already held earlier documents (which is what
      proved the deltas). CI's step 5/5 will produce the virgin-cluster evidence
      on its first green run; until then this is an expectation, not a
      measurement.

## 2) Secrets outside the repository

- [x] **The live secret files are not in git.** Verified:
      `git check-ignore -v deploy/k8s/overlays/dev/secrets.yaml .env` →
      ignored by `.gitignore:68` and `.gitignore:42`. Only
      `secrets.example.yaml` and `.env.example` are tracked.
- [x] **The example files are the documented interface.** The mapping from
      secret to purpose lives in `deploy/k8s/overlays/dev/secrets.example.yaml`
      (including the bootstrap ADMIN and the JWT/OTP material), so a reviewer can
      see which secret unlocks what without seeing a value.
- [x] **Secrets are injected at deploy time, not baked.** `scripts/k8s-up.sh`
      generates the Secret from the example when it is missing; the Dockerfile
      copies no `.env` and `.dockerignore` excludes it.
- [ ] **Open — rotation walked at least once.** The runbooks exist
      (`docs/runbooks/rotate-jwt-keys.md`,
      `docs/runbooks/rotate-database-passwords.md`) but neither rotation has been
      executed in a non-production environment, so the procedure is unproven.
      *To close:* rotate the JWT pair and one database password on kind, verify a
      login and a query afterwards, and record the date and outcome here.

## 3) Backup tested

- [ ] **Open — a backup has been restored.** A backup job/schedule exists in the
      dev overlay (`postgres-backup` configmap) and the procedure is written
      (`docs/runbooks/backup-restore.md`), but no restore has been executed.
      *To close:* take a backup of `bkdash_finance` and one other database,
      restore into a scratch cluster, and verify a known row (for example the
      expense created by the acceptance walk) survives with its totals intact.
      Record the date and the row checked.
- [ ] **Open — restore recency.** No restore has happened yet, so there is
      nothing to call recent. This closes with the item above.
- [ ] **Open — item images in MinIO have no backup.** The platform backups
      cover the PostgreSQL databases and the RabbitMQ definitions only. The
      MinIO data claim keeps item images across pod restarts, but there is no
      snapshot, copy or restore path for them. *To close:* decide whether item
      images need backup and add a copy/restore path, or record an explicit
      risk acceptance.
- [ ] **Open — the on-call person has followed the procedure.** The runbook is
      written but has not been walked by anyone other than its author.

Reference: `docs/runbooks/backup-restore.md`, `docs/runbooks/failed-backup.md`.

## 4) Dead-letter queue monitoring

- [ ] **Open — the DLQ is monitored.** Runbook: `docs/runbooks/dlq.md`
      (inspect, replay, and when not to replay). No alert or review schedule has
      been verified.
      *To close:* show the alert rule (or the review cadence) and the dashboard
      or query that lists failed messages with service, queue and reason.
- [ ] **Open — the procedure has been exercised.** No drill has been run.
      *To close:* publish a message that a consumer rejects, follow
      `docs/runbooks/dlq.md` to find it and decide, replay it, and record the
      outcome. A drill against the kind cluster is enough for evidence.

Related runbook: `docs/runbooks/inventory-event-failed.md`.

## 5) Retention policy

- [x] **A scheduled retention job exists and is verified.** The eight
      `maintenance-<service>` CronJobs run `scripts/ops/maintenance.mjs` nightly
      (03:10–03:45), deleting in 5,000-row batches: published `outbox_events`
      older than 30 days, `processed_messages` older than 14 days, expired
      `idempotency_keys`, plus expired `refresh_tokens` and 90-day `auth_events`
      in auth. Evidence: ADR-072 and
      `docs/tasks/verification/m6.4-verification.md` (script and all thirteen
      CronJobs succeeded on kind). The retention indexes in the
      `20261220000000_retention_indexes` migrations keep each batch delete
      index-backed.
- [x] **A written retention policy exists.** `docs/runbooks/data-retention.md`
      states the periods for application tables, backups and broker
      definitions, logs and the DLQ, and names the platform/product owner roles.
- [ ] **Open — the policy has a named owner and a review record.** The policy
      document exists, but the data owner has not signed it off with a name and
      date. *To close:* review `docs/runbooks/data-retention.md` with the product
      owner and record the name and date here.

## 6) Restore plan

- [ ] **Open — a restore plan beyond "we have backups".** The runbook covers the
      mechanics of a restore, not the incident plan: order of restore, expected
      data-loss window, who executes it, post-restore consistency checks, and
      what to do if the restore itself fails.
      *To close:* write the plan into `docs/runbooks/backup-restore.md`, then
      close it together with section 3.
- [ ] **Open — practiced.** Follows from section 3.

## 7) Permission review

- [x] **The public surface is exactly the auth routes and `/v1/config`.**
      Generated from the gateway's own decorators: 6 of 154 operations carry no
      security scheme — `POST /v1/auth/{register, otp/request, otp/verify,
      refresh, logout}` and `GET /v1/config` — and every other operation
      requires the bearer scheme. This is checkable at any time with the
      contract (`docs/openapi/openapi.json`).
- [x] **Sensitive operations are behind permissions, not routes.** The
      acceptance walk runs as the seeded ADMIN and its token carries the explicit
      permission set (inventory/sales/procurement/production/hr/payroll/
      finance/rates/reports/costs/audit); the gateway guards reject without
      them, and the guarded surface is covered by unit tests
      (`apps/gateway/src/auth/*.spec.ts`).
- [ ] **Open — role-by-role review.** Nobody has reviewed what each role should
      and should not be able to do. *To close:* a table of role → permitted
      operations, reviewed against the business rules in `docs/design/04-auth.md`
      and signed off by the product owner.
- [ ] **Open — override permissions.** `sales:override-credit` and
      `sales:override-price` exist and are exercised by the unit tests, but no
      one has confirmed that only the intended roles hold them.

## 8) Test data separated from real data

- [x] **The walk writes only its own records.** Every code carries the run's
      suffix (`C-ACC-<run>`, `S-PUR-<run>`, `RAW-<run>`, `FG-<run>`, …) and every
      reference is the UUID the API just returned; nothing is read from
      production data and no fixed code is reused across runs.
- [x] **Test identifiers cannot collide with real ones.** `C-ACC-195738` and
      friends follow the reference-code format but carry a time component, so a
      second run cannot answer `duplicate_code`.
- [x] **A test run does not touch the real dataset on a developer machine.** The
      walk targets whatever `GATEWAY_URL` points at; in CI that is the ephemeral
      kind cluster. The remaining risk is a developer pointing it at production —
      recorded below.
- [ ] **Open — a guard against running the gate against production.** Nothing
      stops `GATEWAY_URL` from naming a production gateway. *To close:* require
      an explicit opt-in (for example `ALLOW_NON_DEV=1`) when the host is not
      loopback, or a dedicated `X-Environment: acceptance` header the gateway
      rejects outside dev.

## 9) Observability for the acceptance-relevant paths

- [x] **Errors carry a correlation id.** The error envelope the walk parses is
      `{code, message, details?, correlationId}` (see `docs/api/openapi.md`), and
      the failing runs in this session showed it on every refusal.
- [x] **A red run leaves evidence.** `deploy-smoke.yml` uploads the cluster's
      pods, events and logs on failure (`kind-logs`, `kind-logs-early`) and the
      acceptance report (`acceptance-report`) when step 5/5 fails.
- [ ] **Open — finding the event or fact behind a step.** No one has taken a
      step of the walk (say the production completion) and followed it through
      the outbox, the consumer log and the projection by correlation id.
      *To close:* do it once for two steps (one synchronous, one event-driven)
      and record the queries used.

## 10) Review record

- [ ] **Open — second-person review.** This checklist and the passing run have
      not been reviewed by anyone other than the author. *To close:* one reviewer
      reads this file and the run's report, and either signs it or files the
      disagreements as new open items.
- [ ] **Open — owners and dates for the open items above.** They are recorded,
      but unassigned. *To close:* assign an owner and a target date to each, or
      accept it explicitly as a risk with a reason.

## How to use this checklist

1. Run the gate: `GATEWAY_URL=<gateway>/v1 AUTH_EMAIL=<admin> bash
   scripts/mailpit-forward.sh bash scripts/acceptance.sh`. It must print
   `Acceptance PASSED` and exit 0.
2. Re-read this file against what the run actually did; tick only what you can
   point at.
3. For every unticked item, say what evidence would close it. If the evidence
   cannot be produced in this environment, that is an open item, not a failure
   of the gate.
4. Get a second person to review both the run and the open items.
5. The system is ready when the gate passes and every open item is either
   closed or accepted as a risk with a reason and an owner.

The acceptance script is the machine check; this checklist is the human
judgment around it.