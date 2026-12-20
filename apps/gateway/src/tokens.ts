/**
 * DI tokens of the gateway's M1.8 runtime that carry values Nest cannot
 * resolve alone (wired by AppModule.forRoot). They live here — NOT in
 * app.module.ts — because the guards and the runner import them too, and a
 * provider importing its own module would be a circular import.
 */

/** The revocation store the JWT guard asks on every authenticated request. */
export const SESSION_REVOCATIONS = Symbol('bkdash.gateway.revocations');

/** The throttler storage, registered so its shutdown hook runs. */
export const THROTTLER_STORAGE_INSTANCE = Symbol(
  'bkdash.gateway.throttler-storage',
);

/**
 * The RabbitMQ URL: consumed for `auth.session.revoked` (M1.8) and used for
 * the identity routes' auth RPC calls (M1.9). Optional — a brokerless boot
 * still serves health and the docs, and the identity routes answer 503.
 */
export const GATEWAY_RABBIT_URL = Symbol('bkdash.gateway.rabbit.url');

/** The access-token lifetime of the revocation keys (seconds). */
export const GATEWAY_ACCESS_TOKEN_TTL = Symbol(
  'bkdash.gateway.access-token-ttl',
);

/**
 * The minimum seconds between two OTP sends — auth's own policy, published in
 * `/v1/config` so the client counts down the seconds the server enforces.
 */
export const OTP_RESEND_INTERVAL = Symbol(
  'bkdash.gateway.otp-resend-interval',
);

/**
 * The gateway→auth RPC port the identity routes call (M1.9). Resolved to the
 * `AuthRpcClient` adapter; the controllers inject the token, never the class.
 */
export const AUTH_RPC = Symbol('bkdash.gateway.auth-rpc');

/**
 * An optional `AuthRpcTransport` override (tests own the channel) — the same
 * override spirit as the M1.8 throttler storage, so the adapter's boundary
 * behavior is unit-testable without a broker.
 */
export const AUTH_RPC_TRANSPORT = Symbol('bkdash.gateway.auth-rpc-transport');

/**
 * The gateway→inventory/procurement RPC port the domain routes call (M2.11).
 * Resolved to the `DomainRpcClient` adapter; controllers inject the token.
 */
export const DOMAIN_RPC = Symbol('bkdash.gateway.domain-rpc');

/**
 * The gateway's cached official exchange rates (M5.6), primed over RPC and
 * refreshed by `finance.exchange-rate.updated.v1`.
 */
export const EXCHANGE_RATES = Symbol('bkdash.gateway.exchange-rates');

/** How far a document's rate may stray from the official one before a warning. */
export const RATE_DEVIATION_WARN_PERCENT = Symbol(
  'bkdash.gateway.rate-deviation-warn-percent',
);

/**
 * The reports cache (M5.9.1): Redis in a host that has it, the in-process map
 * in the tests, which never talk to Redis.
 */
export const REPORT_CACHE = Symbol('bkdash.gateway.report-cache');

/**
 * The gateway's `Idempotency-Key` replay store (P0.1): shared Redis in a host
 * that has it, an in-process map in the tests.
 */
export const IDEMPOTENCY_STORE = Symbol('bkdash.gateway.idempotency-store');

/**
 * The short cache in front of the item list (M2.11): shared Redis in
 * production so a write invalidates every replica's list, in-process memory
 * in the e2e suites without Redis.
 */
export const ITEM_LIST_CACHE = Symbol('bkdash.gateway.item-list-cache');

/**
 * The ONE shared Redis connection of the gateway's non-blocking stores,
 * registered for the shutdown hook (the stores do not close a shared client).
 */
export const GATEWAY_REDIS_CLIENT = Symbol('bkdash.gateway.redis-client');

/** An optional `DomainRpcTransport` override (tests own the channel). */
export const DOMAIN_RPC_TRANSPORT = Symbol(
  'bkdash.gateway.domain-rpc-transport',
);

