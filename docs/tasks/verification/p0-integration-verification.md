# P0 — one branch, what is in it, and what is not

Date: 2026-12-04. Base `main` at `eb46c3e`. Branch `feat/p0-complete`.

The owner asked for the whole P0 in one PR instead of one PR per task. Six P0
branches were open from earlier sessions; this branch consolidates them and
adds the work they left out.

## What the branch contains

Merged (each had its own commits and tests):

| source | task | note |
| --- | --- | --- |
| `feat/p0.1-named-contract` (this session) | P0.1, P0.2, P0.4, P0.5 | 144 → named models, refusal codes, ETag/304, `/me` matrix |
| `feat/p0.6-finance-lists` (PR #44) | P0.6.1 | `GET /expenses`, `GET /transfers` |
| `feat/p0.8-account-deletion` (PR #45) | P0.8 | `DELETE /me`, anonymisation, retention |
| `fix/otp-fail-closed` (PR #41) | auth hardening | OTP fails closed, pepper runbook |
| `docs/p0-gate-audit` (PR #46) | the audit | `p0-verification.md` |
| (absorbed, not merged) `feat/p0-contract-and-config` (PR #43) | P0.4 | its OTP cooldown field was ported into this session's config controller; its model-naming implementation was superseded by the P0.1 one |

New on this branch:

- **P0.3**: the rate log (`GET /exchange-rates`, keyset-paged), `/current` on
  its own path, and ADR-087 settling who prices a customer order.
- **P0.6.2–P0.6.3**: `GET /customers/{id}/exposure`,
  `GET /reports/receivables-aging`.

## Gates

| command | result |
| --- | --- |
| `npm run typecheck` | pass |
| `npm run lint` | 0 warnings / 0 errors, 525 files |
| `npm test` | **700 passed, 1 skipped** (91 files) |
| `OPENAPI_OUT=… openapi.generate` | pass — current snapshot (2026-12-20, task 1.11): 153 operations over 116 paths, 154 named components, 0 inline bodies, 0 dangling `$ref`, every route documented, `Idempotency-Key`/error-envelope gates green |
| `npx @redocly/cli@2.87.0 lint` | 0 errors, 1 warning (the `localhost` server entry — P0.9) |

## What P0 still lacks, stated plainly

- **P0.6.4** (`GET /me/invoices`, `GET /me/payments`) — optional in the task,
  not added.
- **P0.6's index + `EXPLAIN (ANALYZE, BUFFERS)` bullet** — needs a Postgres with
  representative data; nothing was measured, so nothing is claimed.
- **P0.9 staging** — not started. It needs inputs the repository cannot supply:
  a stable hostname and certificate for the staging origin, a secret store to
  source TLS and app secrets from, and the decision of where the nightly reset
  runs. The manifests it implies (overlay, seeded role accounts, guarded OTP
  retrieval, reset CronJob, smoke script, runbook) are designed but not written,
  because they would be unverifiable YAML until those inputs exist.
- **P0.7 push** — implemented in task 1.11; see `p0.7-verification.md`.

## Not checked

- **CI has not run on this branch** at the time of writing.
- **No e2e / integration suite ran locally**: they need Postgres, RabbitMQ and
  Redis. That means the two new read routes, the rate log and the merged P0.8
  deletion flow were verified by unit tests and typecheck only.
- **No deployed origin exists** (P0.9), so nothing was exercised over HTTP
  against a real gateway.
