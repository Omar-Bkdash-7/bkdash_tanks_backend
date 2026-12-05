# ADR-088 — A gateway-wide Idempotency-Key replay guard

- Status: accepted (P0.1)
- Date: 2026-12-05
- Supersedes: nothing. Extends ADR-084 (an optional header is not a breaking
  change to `/v1`) and leaves ADR-045/048/049 (the service-side money claim)
  in place.

## Context

P0.1 requires `Idempotency-Key` on state transitions, or an exception list
with a reason per exception. After #47 the document carried the header on 13
of 82 mutations, all in sales/finance. The other 69 mutating routes — stock,
production, payroll, procurement, expenses, transfers, exchange rates, users
and configuration — had neither the header nor a replay guarantee.

Two facts constrained the fix:

1. **The gateway has no database** (docs/design/01-summary.md). The existing
   `idempotency_keys` claim lives in the owning service's transaction, next to
   the document it guards. The gateway cannot use that table.
2. **The gateway already requires a shared Redis** for rate limiting and
   session revocation (`GATEWAY_REDIS_URL`), and a per-replica cache cannot
   make a retry that lands on another replica replay. Whatever the gateway
   uses has to be shared for the same reason the throttler is.

The service-side claim remains the stronger guarantee where it exists: it
commits the replay record and the business effect in one database
transaction. A transport-level guard cannot promise that.

## Decision

**The gateway owns the HTTP replay guarantee for every mutation, except the
ones listed with a reason in `apps/gateway/src/http/idempotency-policy.ts`.**

- A global `IdempotencyReplayInterceptor` runs after the auth guards (so the
  scope is the verified subject) and before pipes and the handler. A request
  without the header passes through: adding a REQUIRED header to an operation
  already published is a breaking change to `/v1` (ADR-084). The app sends one
  on every write.
- The decision table is shared by the runtime guard and the OpenAPI
  generator. An operation is guarded **by default**; the six exemptions are
  the five auth/session routes (single-use credentials must never be replayed
  from a shared cache) and `POST /v1/stock/availability` (a read that happens
  to use POST). Each carries a written reason. The contract inventory test
  fails if a mutation is neither covered nor exempt, and fails if an
  exemption names an operation the contract does not have.
- The store is the shared Redis, one HASH per `(user, concrete path, key)`
  with the same 24-hour window as the table. The Redis key hashes the scope,
  so no user id is copied into the shared cache. A request's canonical hash is
  `sha256(method, path, body)` from `libs/idempotency` — the same function the
  table uses, so key order and re-encoded JSON never cause a false conflict.
- Claim, complete and discard are single Lua scripts. The claim is
  insert-first and atomic, so exactly one of two racing replicas wins.
  Complete and discard only touch the owner's request hash and only an
  `IN_PROGRESS` row; a completed answer is irreversible.
- The HTTP answers match the API that already existed:
  - same key + same body → replay the stored status and body;
  - same key + different body → `409 key_conflict`;
  - the first request still running → `409 request_in_progress`;
  - a non-2xx answer or a thrown handler releases the key so the client may
    fix the request and retry the same key;
  - the store is unavailable → `503 service_unavailable` (fail closed: a
    write with an unverifiable replay claim is not executed);
  - the business write succeeded but recording the answer failed → return the
    success answer and leave the claim `IN_PROGRESS`; a retry is refused
    instead of writing a second document, and the claim expires with its TTL.
- `RateDeviationInterceptor` stays outside the replay guard, so a replayed
  answer still carries the current request's deviation header.

The 13 sales/finance routes keep their service-side claim. The gateway record
is transport-time and short-lived; the table is the durable, effect-atomic
record for money. Both run; neither replaces the other.

## Consequences

- A new mutation is covered the day it is added. Forgetting the policy is a
  test failure, not a silent hole.
- Redis is now on the write path. A Redis outage refuses mutations with a
  `503` instead of risking a double write; reads and auth keep working.
- Successful mutation answers are cached for 24 hours under a user-scoped
  key. Auth/session answers are exempt precisely because they are credentials.
  Error answers are not cached, so their `correlationId` is always the current
  request's.
- The header stays `required: false` in the contract for routes that already
  existed (`/v1` compatibility), but the inventory gate proves every mutation
  documents it. The app's contract test is the place to make it required for
  the app.
- The service-level `idempotency_keys` table, its cleanup CronJob and the
  money routes' tests are unchanged.
