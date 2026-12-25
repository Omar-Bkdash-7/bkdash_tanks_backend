# ADR-016: The gateway rate limiting and the session revocation — the shared Redis store, the per-identity auth damper and the revoked-session guard (M1.8)

## Status

Accepted

## Context

M1.8 (docs/tasks/m1.md) adds three things on top of the M1.7 gateway
skeleton:

1. `@nestjs/throttler` with a **shared Redis store**: a general limit per
   IP and user, a stricter one on OTP routes, limit headers. The task
   explicitly allows a small `ThrottlerStorage` with INCR and PEXPIRE
   "if the package does not support Nest 12" — and it does not:
   `@nest-lab/throttler-storage-redis@1.2.0` peers only up to
   `@nestjs/common ^11`, while `@nestjs/throttler@6.7.1` supports Nest 12.
2. An extra limit **per email and phone inside `auth`**.
3. A consumer of `auth.session.revoked` that writes
   `revoked:sid:{sid}` for the access-token lifetime, and the guard that
   rejects revoked sessions.

Verify items: with two gateway replicas the limit is shared; a revoked
session is rejected within seconds. Design source of truth: the Redis-keys
table of docs/design/04-auth.md — `rl:{scope}:{key}` (rate-limit counters,
TTL = window) and `revoked:sid:{sid}` (revoked-session flag, TTL =
access-token lifetime). Session rule 4 (the access token lives 10–15
minutes and carries `sid`) and OTP rule 3 (the OTP request response is
identical whether or not the account exists) shape the contracts.

## Decisions

### 1. One new dependency: `@nestjs/throttler@^6.7.1` — the store is ours

The only new package is the task's explicit ask (`@nestjs/throttler`,
Nest-12-compatible). The lab storage package pins Nest ^11, so the custom
`RedisThrottlerStorage` implements the ONE method of the v6 storage
contract (`increment(key, ttl, limit, blockDuration, throttlerName)`) on
top of ioredis with a single Lua command (`gatewayThrottleHit`):
INCR the counter, PEXPIRE it on the first hit, defensively re-arm a
key whose TTL a manual mutation removed (PTTL < 0 — an immortal counter
would brick the IP/user forever), and return `{count, pttl}`. The record's
`isBlocked` is decided BY THE STORE (`totalHits > limit`) — that is the
contract the v6 guard consumes; `blockDuration` is ignored because with a
fixed window the window IS the block period. Units: the framework hands
ttl in MILLISECONDS (PEXPIRE's unit too) and expects `timeToExpire`/
`timeToBlockExpire` in SECONDS (the header values).

### 2. The keys are the design's `rl:{scope}:{key}` — verbatim, no hashing

The scope names the limiter (`general-ip`, `general-user`, `otp-ip`) and
the key is the identifier itself (IP, user uuid). No sha256 on the
gateway side: these keys are operationally readable (`redis-cli --scan
--pattern 'rl:*'` answers "who is being throttled"), the IP is not PII
the way an email is, and a uuid in a key is already opaque. The tracker
carries a `|` separator (`user|{sub}` / `ip|{ip}`) so the key builder can
split kind from identity unambiguously — IPv6's `:` never collides.

### 3. Named throttlers; the stricter ones are gated by route markers

v6's guard loops over the GLOBAL throttler names only (route-level
`@Throttle` only overrides numbers of existing names), so the stricter
OTP limit is a second NAMED throttler (`otp`) whose `skipIf` reads an
`@OtpRoute()` metadata marker (`bkdash.otpRoute`): it applies ONLY on the
routes the marker decorates — a global un-gated `otp` throttler would
spend the strict budget on EVERY route. Item-image uploads
(`POST /v1/items/images`) carry `@ImageUploadRoute()` (`bkdash.imageUploadRoute`)
and get a third named throttler (`image-upload`), keyed per user like the
general authenticated budget: the upload accepts up to 5 MiB of base64 JSON,
so it is damped to 10 per user per minute by default instead of sharing the
60/minute general ceiling alone. Its keys are `rl:image-upload-user:{sub}`
(and `rl:image-upload-ip:{ip}` if the route were ever anonymous). The general `default` throttler
resolves its limit PER REQUEST: the user limit for authenticated
requests (the tracker is `user|{sub}` — the JWT guard runs FIRST so
`request.auth` exists), the IP limit for anonymous ones. Both scopes
live in the same window; OTP routes consume the general budget too (it
is the ceiling) plus the stricter OTP damper on top.

Guard order (APP_GUARD registration order): **JwtAuthGuard →
GatewayThrottlerGuard → RolesGuard → PermissionsGuard** — identity
first, so the throttler's per-user scope reads verified claims. The
health probes (`/health/live`, `/health/ready`) are skipped by path for
the same reason the JWT guard exempts them. The 429 message is
client-facing ("Too many requests, please try again later.") and the
shared filter renders code `TOO_MANY_REQUESTS`; headers are the v6
standard (`X-RateLimit-Limit/Remaining/Reset` + `Retry-After`, seconds),
unsuffixed for the default throttler and suffixed for the named ones
(`*-otp`, `*-image-upload`; the framework's naming).

### 4. `GATEWAY_REDIS_URL` is REQUIRED at boot — per-instance state is the bug

`AppModule.forRoot` reads `GATEWAY_REDIS_URL` directly (the same way auth
reads `AUTH_REDIS_URL`) and fails fast when it is absent UNLESS tests
pass BOTH explicit overrides (`throttlerStorage` + `revocationStore`,
they must come together). A silently per-instance rate limit or
revocation store in production is exactly the bug M1.8 exists to prevent
— two replicas that each keep their own Map share nothing, and the
verify item is void. The runtime (`loadGatewayRuntimeConfig`) carries
the broker URL (optional → brokerless boots stay legitimate), the
access-token TTL and the seven limit knobs (defaults: ip 120, user 60,
window 60s, otp 10, otp window 60s, image upload 10, image-upload window
60s). DI tokens that carry values Nest
cannot resolve alone live in `apps/gateway/src/tokens.ts` — NOT in
app.module.ts — because the guards and the runner import them too, and a
provider importing its own module would be a circular import.

### 5. Revocation: TWO key families, because the event has two shapes

`auth.session.revoked`'s data is a closed union: `{sid}` (logout, token
reuse — one session) and `{userId}` (the suspension's revokeAllSessions —
the publisher CANNOT enumerate the victim's sessions). The design's table
fixes `revoked:sid:{sid}`; the user shape needs a second family,
`revoked:user:{userId}`, which the guard checks for every request of that
user (both families in ONE pipelined EXISTS round-trip). The consumer
maps the shapes one-to-one; a foreign event type is acked without action
(a topology mistake must not spin the retry policy), a bad payload
throws (the base class routes it to the DLQ).

TTL = access-token lifetime **+ 60 s buffer**. Overshooting is FREE — an
expired token fails verification regardless of the flag; undershooting
would let a still-valid token of a revoked session back in, so the
buffer errs on the long side. Revocation is checked in the JWT guard
AFTER verification (only valid tokens can be revoked) and FAILS OPEN at
both layers (the store catches Redis errors → warn log; the guard catches
any store failure → warn log): the revocation already happened in auth
(the source of truth — refreshes are dead there); a Redis outage must
not turn one dead session into a full API outage. The rejection is 401
"Session revoked" — a distinct message, rethrown as-is, never masked as
"invalid token".

The consumer rides the shared `EventConsumer` (queue `gateway.auth`,
the `<consumer>.<producer>` topology naming; DLQ `gateway.auth.dlq`;
pattern `auth.session.revoked.*` on the `bkdash.events` topic exchange)
inside `SessionRevocationRunner`, which mirrors auth's runner lifecycle
(amqp connect at bootstrap, idempotent topology, consumer start, cancel
+ capped 1s channel close at shutdown) and no-ops when the broker URL is
absent (brokerless boots).

### 6. The auth-side damper: per email and per phone, BEFORE the lookups

`auth` gets its own small store (`RedisRateLimitStore`, the same Lua
shape as the gateway's) behind an interface (`AuthRateLimitStore`) with
an in-memory fake for tests — the OtpModule pattern. The OTP request
flow counts `rl:otp-email:{sha256(email)}` (the SAME canonical hash the
OTP keys use) BEFORE the user lookup — the cheapest possible rejection;
the register flow counts `rl:register-email:{hash}` and
`rl:register-phone:{phone}` BEFORE the duplicate checks. A breach:

- OTP request → the SAME `{ ok: true }` as a fresh send, silently (the
  resend-cooldown UX of rule 3 verbatim — zero contract churn, no
  enumeration surface), logged internally;
- register → `{ ok: false, reason: 'rate_limited' }` — an ADDITIVE
  contract change (a new member of `authRegisterResponseSchema`'s reason
  enum), the one place a typed in-band failure fits registration's
  caller-facing error model.

The store FAILS OPEN on a Redis error (warn log): this limiter is a
defense-in-depth damper for the notification pipeline and the users
table — an outage must not become a login/registration outage. The
limits are config (`AUTH_OTP_EMAIL_LIMIT` 5, `AUTH_REGISTER_LIMIT` 5 for
both counters, `AUTH_RATE_LIMIT_WINDOW_SECONDS` 900) aggregated into
`loadAuthRuntimeConfig`; the store rides the SAME `AUTH_REDIS_URL` the
OTP store requires in production boots (tests without Redis keep the
limiter off — the runner injects it optionally).

### 7. Boot probes and cold starts

The Redis stores disable the offline queue (a dead Redis must not hang
the hot path behind endless reconnects) and expose `whenReady()` — a
boot probe the int/e2e specs await; the throttler's `increment` awaits
it first so a cold-start request waits out the handshake (milliseconds)
instead of 500ing. `request.ip` is the socket address unless `trust proxy` is
configured — behind a load balancer the deployment must trust the right number
of proxy hops or every client shares the LB's IP. M1.11+ noted this as a
deployment concern; the gateway now reads `GATEWAY_TRUST_PROXY_HOPS` (default
`0`, so direct exposure ignores spoofable `X-Forwarded-For`), and the
Kubernetes gateway Deployment sets it to `1` for Envoy Gateway, the public
ingress the base network policy allows.

## Consequences

- Two replicas share ONE budget and ONE revocation state — the verify
  item holds by construction (the e2e runs TWO full apps over one Redis).
- A revoked session dies within seconds of the event (the consumer's
  write → the guard's read on shared Redis), fleet-wide, for both event
  shapes; suspension (the `{userId}` shape) kills every session of the
  user at once.
- The throttler's Redis errors surface loudly (a 500 envelope — rate
  limiting silently disabled would be the attack it exists to stop),
  while the revocation check and the auth damper fail open (an outage
  never blocks login) — each layer degrades on purpose.
- M1.9 hangs `@OtpRoute()` on the identity routes and inherits the
  stricter damper; the `rate_limited` reason is already in the register
  contract.
- Known trade-offs: fixed-window bursts at window boundaries (accepted —
  the design's keys and TTL fix the semantics), the OTP throttler's
  suffixed `Retry-After-otp` header (framework naming), and unhashed
  gateway keys (readability chosen deliberately; auth's EMAIL keys stay
  hashed like the OTP keys, the phone is E.164-canonical already).
