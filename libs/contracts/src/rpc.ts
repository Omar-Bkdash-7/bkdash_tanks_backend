import { z } from 'zod';
import { userRoleSchema, userStatusSchema } from './events.js';

/**
 * The auth login RPC messages (docs/tasks/m1.md M1.4): `auth.otp.request`
 * and `auth.otp.verify`. Like every RPC of the catalog they are
 * request/reply over RabbitMQ queues named after the message — but unlike
 * events they are NOT envelopes: plain validated payloads, the reply is
 * `{ result }` / `{ error }` by the RpcServer convention.
 *
 * Anti-enumeration is contractual (docs/design/04-auth.md OTP rule 3): the
 * `auth.otp.request` response is the constant `{ ok: true }` — whether or
 * not the account exists, whether the send happened or a resend cooldown
 * suppressed it. Everything else (issuing, delivery, audit) is a side
 * effect the auth service owns.
 */

/** Queue names — the message name IS the queue name (RPC convention). */
export const AUTH_OTP_REQUEST_RPC = 'auth.otp.request';
export const AUTH_OTP_VERIFY_RPC = 'auth.otp.verify';

/** Optional request context for the audit trail (never echoed back). */
const requestContext = {
  ip: z.string().max(45).optional(),
  userAgent: z.string().max(300).optional(),
};

/**
 * Every RPC schema is `.strict()`: unknown fields are a contract violation,
 * not data to ignore — and on RESPONSES the closedness is the
 * anti-enumeration guarantee itself (an extra `userId` on `auth.otp.request`
 * would be an enumeration leak).
 */
export const authOtpRequestMessageSchema = z
  .object({
    /** The address to send the login code to. */
    email: z.email().max(254),
    ...requestContext,
  })
  .strict();

export type AuthOtpRequestMessage = z.infer<typeof authOtpRequestMessageSchema>;

/**
 * The constant response of `auth.otp.request` — the shape is fixed by rule 3
 * so a missing account and a suppressed resend are indistinguishable.
 */
export const authOtpRequestResponseSchema = z
  .object({ ok: z.literal(true) })
  .strict();

export type AuthOtpRequestResponse = z.infer<typeof authOtpRequestResponseSchema>;

export const authOtpVerifyMessageSchema = z
  .object({
    email: z.email().max(254),
    /**
     * 4–10 digits: the store comparison and the attempt accounting are exact
     * to the configured `AUTH_OTP_CODE_LENGTH`; the message stays
     * length-agnostic so changing the policy needs no contract change.
     */
    code: z.string().regex(/^\d{4,10}$/, 'must be 4-10 digits'),
    ...requestContext,
  })
  .strict();

export type AuthOtpVerifyMessage = z.infer<typeof authOtpVerifyMessageSchema>;

/** Success: a bearer access token the gateway verifies locally, plus the
 * refresh token that opens the session's rotation family (M1.5). */
export const authOtpVerifySuccessSchema = z
  .object({
    ok: z.literal(true),
    accessToken: z.string().min(1),
    refreshToken: z.string().min(1),
    tokenType: z.literal('Bearer'),
    /** Seconds the ACCESS token lives (10-15 minutes per design rule 4). */
    expiresInSeconds: z.number().int().min(1),
  })
  .strict();

/** Failure with a machine-readable reason; `attemptsLeft` only on `invalid`. */
export const authOtpVerifyFailureSchema = z
  .object({
    ok: z.literal(false),
    reason: z.enum(['invalid', 'locked', 'not_found']),
    attemptsLeft: z.number().int().min(0).optional(),
  })
  .strict();

export const authOtpVerifyResponseSchema = z.union([
  authOtpVerifySuccessSchema,
  authOtpVerifyFailureSchema,
]);

export type AuthOtpVerifySuccess = z.infer<typeof authOtpVerifySuccessSchema>;
export type AuthOtpVerifyFailure = z.infer<typeof authOtpVerifyFailureSchema>;
export type AuthOtpVerifyResponse = z.infer<typeof authOtpVerifyResponseSchema>;

/** Parses one side of an RPC exchange, rethrowing with a named message. */
export function parseOtpRequestMessage(value: unknown): AuthOtpRequestMessage {
  return authOtpRequestMessageSchema.parse(value);
}

export function parseOtpVerifyMessage(value: unknown): AuthOtpVerifyMessage {
  return authOtpVerifyMessageSchema.parse(value);
}

/*
 * ─── M1.5: registration, refresh and logout ────────────────────────────────
 */

/** Queue names — the message name IS the queue name (RPC convention). */
/** P0.7 push device registry (notification service, gateway → notification). */
export const NOTIFICATION_DEVICE_REGISTER_RPC = 'notification.device.register';
export const NOTIFICATION_DEVICE_REMOVE_RPC = 'notification.device.remove';

export const AUTH_REGISTER_RPC = 'auth.register';
export const AUTH_REFRESH_RPC = 'auth.refresh';
export const AUTH_LOGOUT_RPC = 'auth.logout';

/** ITU-T E.164: "+" then 1–15 digits, first digit 1–9. */
const E164_PATTERN = /^\+[1-9]\d{1,14}$/;

/**
 * The phone shape every message and every HTTP surface that accepts a phone
 * uses — one rule, not one copy per caller (M1.9's REST bodies omit the
 * message's audit fields but must not restate the format).
 */
export const e164PhoneSchema = z
  .string()
  .regex(E164_PATTERN, 'must be E.164 (e.g. +9647701234567)');

export const authRegisterMessageSchema = z
  .object({
    email: z.email().max(254),
    phone: e164PhoneSchema,
    fullName: z.string().trim().min(1).max(120),
    /** Language of messages; the users row defaults to `ar`. */
    locale: z.enum(['ar', 'en']).optional(),
    ...requestContext,
  })
  .strict();

export type AuthRegisterMessage = z.infer<typeof authRegisterMessageSchema>;

/**
 * Success carries the created user's id (a CUSTOMER in PENDING, activated by
 * the first successful OTP — rule 6). A duplicate email or phone is a typed
 * failure, not a transport error: the caller can render a field-level
 * message (the M1.5 verify item demands a CLEAR error).
 */
export const authRegisterResponseSchema = z.union([
  z
    .object({ ok: z.literal(true), userId: z.uuid() })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      // `rate_limited` (M1.8, ADDITIVE): auth's per-email/per-phone limit
      // spent for the window — a retryable condition, a client MAY wait
      // for `Retry-After`-style backoff, unlike the duplicates.
      reason: z.enum(['duplicate_email', 'duplicate_phone', 'rate_limited']),
    })
    .strict(),
]);

export type AuthRegisterResponse = z.infer<typeof authRegisterResponseSchema>;

/**
 * The presented refresh token rides the message in full (the server stores
 * only its SHA-256); size-capped to keep a hostile queue payload bounded.
 */
const refreshTokenField = z.string().min(20).max(2_000);

export const authRefreshMessageSchema = z
  .object({
    refreshToken: refreshTokenField,
    ...requestContext,
  })
  .strict();

export type AuthRefreshMessage = z.infer<typeof authRefreshMessageSchema>;

/**
 * Success rotates the family: a NEW refresh token rides back with the fresh
 * access token. `revoked` means the presented token was already rotated or
 * revoked — possible theft, the whole family has been revoked (rule 5).
 */
export const authRefreshResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      accessToken: z.string().min(1),
      refreshToken: z.string().min(1),
      tokenType: z.literal('Bearer'),
      expiresInSeconds: z.number().int().min(1),
    })
    .strict(),
  z
    .object({ ok: z.literal(false), reason: z.enum(['invalid', 'revoked']) })
    .strict(),
]);

export type AuthRefreshResponse = z.infer<typeof authRefreshResponseSchema>;

export const authLogoutMessageSchema = z
  .object({
    refreshToken: refreshTokenField,
    ...requestContext,
  })
  .strict();

export type AuthLogoutMessage = z.infer<typeof authLogoutMessageSchema>;

/**
 * The constant logout response (the OTP rule 3 discipline applied to
 * logouts): whether the token was valid, already rotated or unknown, the
 * answer is `{ ok: true }` — logout is idempotent and must not leak session
 * state. The `auth.session.revoked` event is the real result.
 */
export const authLogoutResponseSchema = z
  .object({ ok: z.literal(true) })
  .strict();

export type AuthLogoutResponse = z.infer<typeof authLogoutResponseSchema>;

export function parseRegisterMessage(value: unknown): AuthRegisterMessage {
  return authRegisterMessageSchema.parse(value);
}

export function parseRefreshMessage(value: unknown): AuthRefreshMessage {
  return authRefreshMessageSchema.parse(value);
}

export function parseLogoutMessage(value: unknown): AuthLogoutMessage {
  return authLogoutMessageSchema.parse(value);
}

/*
 * ─── M1.6: user and permission management (ADMIN only) ─────────────────────
 */

/** Queue names — the message name IS the queue name (RPC convention). */
export const AUTH_USER_CREATE_RPC = 'auth.user.create';
export const AUTH_USER_SET_PERMISSIONS_RPC = 'auth.user.set-permissions';
export const AUTH_USER_SET_STATUS_RPC = 'auth.user.set-status';
export const AUTH_USER_DELETE_RPC = 'auth.user.delete';
export const AUTH_USERS_LIST_RPC = 'auth.users.list';
/** Named in the catalog (12-events.md): notification to auth. */
export const AUTH_USERS_BY_PERMISSION_RPC = 'auth.users.by-permission';
/** Service-to-service (notification to auth): ACTIVE users of one role (customer push). */
export const AUTH_USERS_BY_ROLE_RPC = 'auth.users.by-role';

/** A catalog permission string on the wire (`module:action`, ≤ 60 chars).
 * Catalog MEMBERSHIP is validated by the handler against the shared
 * `@bkdash/common` catalog — the single source of truth lives there, and
 * this contracts library stays free of it. */
export const permissionWireSchema = z
  .string()
  .regex(/^[a-z]+:[a-z-]+$/, 'must be `module:action` (e.g. sales:read)')
  .max(60);

/** Who performs a management RPC — auth re-verifies the role from its OWN
 * database on every call (the broker is not a trust boundary). */
const actorField = z.object({ userId: z.uuid() }).strict();

/**
 * The account fields of a creation, WITHOUT the actor and the audit context:
 * the gateway's `POST /v1/users` body (M1.9) is exactly this shape, and it
 * is exported so the REST surface derives from the contract instead of
 * restating the rules (the E.164 phone above is the case that matters).
 */
export const authUserCreateFieldsSchema = z
  .object({
    email: z.email().max(254),
    phone: e164PhoneSchema,
    fullName: z.string().trim().min(1).max(120),
    role: z.enum(['ADMIN', 'STAFF']).default('STAFF'),
    /** Language of messages; the users row defaults to `ar`. */
    locale: z.enum(['ar', 'en']).optional(),
    /** STAFF only — granted to the new account verbatim. */
    permissions: z.array(permissionWireSchema).max(30).optional(),
  })
  .strict();

/**
 * Creates a STAFF (or ADMIN) account: PENDING until the first successful
 * OTP (rule 6). ADMIN holds the whole catalog implicitly, so explicit
 * `permissions` are a STAFF-only concept — the refinement rejects the
 * combination up front.
 */
export const authUserCreateMessageSchema = authUserCreateFieldsSchema
  .extend({
    actor: actorField,
    ...requestContext,
  })
  .refine(
    (message) => message.role !== 'ADMIN' || !message.permissions?.length,
    'permissions apply to STAFF only — ADMIN holds the catalog implicitly',
  );

export type AuthUserCreateMessage = z.infer<typeof authUserCreateMessageSchema>;

/** The same typed duplicate answers as self-registration, plus the actor
 * check: only an ACTIVE ADMIN manages users (auth re-verifies from the DB). */
export const authUserCreateResponseSchema = z.union([
  z.object({ ok: z.literal(true), userId: z.uuid() }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['forbidden', 'duplicate_email', 'duplicate_phone']),
    })
    .strict(),
]);

export type AuthUserCreateResponse = z.infer<typeof authUserCreateResponseSchema>;

/** FULL replacement of a STAFF account's permission set (an empty array
 * revokes everything). The response echoes the applied set. */
export const authUserSetPermissionsMessageSchema = z
  .object({
    actor: actorField,
    userId: z.uuid(),
    permissions: z.array(permissionWireSchema).max(30),
    ...requestContext,
  })
  .strict();

export type AuthUserSetPermissionsMessage = z.infer<
  typeof authUserSetPermissionsMessageSchema
>;

export const authUserSetPermissionsResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      userId: z.uuid(),
      permissions: z.array(permissionWireSchema),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['forbidden', 'not_found', 'not_staff']),
    })
    .strict(),
]);

export type AuthUserSetPermissionsResponse = z.infer<
  typeof authUserSetPermissionsResponseSchema
>;

/** Desired END state: `SUSPENDED` revokes every live session of the user
 * (through the outbox, with the events); `ACTIVE` re-activates a suspended
 * one. A PENDING user can only be activated by the first successful OTP
 * (rule 6) — answering `pending_activation`. Idempotent: the end state
 * already held answers `{ ok: true }` without events. */
export const authUserSetStatusMessageSchema = z
  .object({
    actor: actorField,
    userId: z.uuid(),
    status: z.enum(['ACTIVE', 'SUSPENDED']),
    ...requestContext,
  })
  .strict();

export type AuthUserSetStatusMessage = z.infer<
  typeof authUserSetStatusMessageSchema
>;

export const authUserSetStatusResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      userId: z.uuid(),
      status: z.enum(['ACTIVE', 'SUSPENDED']),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['forbidden', 'not_found', 'pending_activation']),
    })
    .strict(),
]);

export type AuthUserSetStatusResponse = z.infer<
  typeof authUserSetStatusResponseSchema
>;

/**
 * Self-service erasure behind `DELETE /v1/me` (P0.8): the caller's own
 * `userId` — never a body field on the HTTP route — and the audit context.
 * Only a CUSTOMER may use it; staff and admin accounts are retired through
 * user management, not through the customer app.
 */
export const authUserDeleteMessageSchema = z
  .object({
    userId: z.uuid(),
    ...requestContext,
  })
  .strict();

export type AuthUserDeleteMessage = z.infer<typeof authUserDeleteMessageSchema>;

/**
 * The deletion is idempotent in effect (the anonymised row is written with
 * stable placeholders), but a second call cannot arrive with a live token:
 * deletion revokes every session. `not_found` is the race where the row was
 * already removed by another path; `forbidden` is a non-CUSTOMER account.
 */
export const authUserDeleteResponseSchema = z.union([
  z.object({ ok: z.literal(true) }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['forbidden', 'not_found']),
    })
    .strict(),
]);

export type AuthUserDeleteResponse = z.infer<typeof authUserDeleteResponseSchema>;

/** Paged listing for an admin UI. Defaults: newest first, 20 per page. */
export const authUsersListMessageSchema = z
  .object({
    actor: actorField,
    limit: z.number().int().min(1).max(100).default(20),
    offset: z.number().int().min(0).default(0),
    role: userRoleSchema.optional(),
    status: userStatusSchema.optional(),
    ...requestContext,
  })
  .strict();

export type AuthUsersListMessage = z.infer<typeof authUsersListMessageSchema>;

/** One listed user. `permissions` is the EFFECTIVE set: empty for ADMIN
 * (implicit catalog) and CUSTOMER (none), the rows for STAFF. */
export const authUserSummarySchema = z
  .object({
    id: z.uuid(),
    email: z.string().max(254),
    phone: z.string().max(20),
    fullName: z.string().min(1).max(120),
    role: userRoleSchema,
    status: userStatusSchema,
    locale: z.enum(['ar', 'en']),
    permissions: z.array(permissionWireSchema),
  })
  .strict();

export type AuthUserSummary = z.infer<typeof authUserSummarySchema>;

export const authUsersListResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      users: z.array(authUserSummarySchema),
      total: z.number().int().min(0),
      limit: z.number().int().min(1).max(100),
      offset: z.number().int().min(0),
    })
    .strict(),
  z.object({ ok: z.literal(false), reason: z.literal('forbidden') }).strict(),
]);

export type AuthUsersListResponse = z.infer<typeof authUsersListResponseSchema>;

/**
 * One recipient of a staff alert: auth resolves both the email (for the
 * mail channel) and the auth user id (for the push channel, P0.7).
 */
export const authUserRecipientSchema = z
  .object({
    userId: z.uuid(),
    email: z.string().max(254),
    locale: z.enum(['ar', 'en']),
  })
  .strict();

export type AuthUserRecipient = z.infer<typeof authUserRecipientSchema>;

/**
 * Service-to-service recipient read by role (notification → auth, P0.7):
 * the ACTIVE users of one role with the ids and locales the push channel
 * needs. No actor: this is a broker-internal read, not user management.
 */
export const authUsersByRoleMessageSchema = z
  .object({ role: userRoleSchema })
  .strict();

export type AuthUsersByRoleMessage = z.infer<typeof authUsersByRoleMessageSchema>;

export const authUsersByRoleResponseSchema = z
  .object({
    ok: z.literal(true),
    role: userRoleSchema,
    users: z.array(authUserRecipientSchema),
  })
  .strict();

export type AuthUsersByRoleResponse = z.infer<typeof authUsersByRoleResponseSchema>;

/**
 * Service-to-service (`notification to auth`, 12-events.md): the email
 * addresses of ACTIVE holders of a permission — STAFF by explicit row,
 * ADMIN implicitly. NO actor: this is a broker-internal read, not user
 * management. `users` is additive (P0.7): it carries the auth user ids and
 * locales the push channel needs, while `emails` stays for existing callers.
 */
export const authUsersByPermissionMessageSchema = z
  .object({ permission: permissionWireSchema })
  .strict();

export type AuthUsersByPermissionMessage = z.infer<
  typeof authUsersByPermissionMessageSchema
>;

export const authUsersByPermissionResponseSchema = z
  .object({
    ok: z.literal(true),
    permission: permissionWireSchema,
    emails: z.array(z.string().max(254)),
    users: z.array(authUserRecipientSchema).optional(),
  })
  .strict();

export type AuthUsersByPermissionResponse = z.infer<
  typeof authUsersByPermissionResponseSchema
>;

export function parseUserCreateMessage(value: unknown): AuthUserCreateMessage {
  return authUserCreateMessageSchema.parse(value);
}

export function parseUserSetPermissionsMessage(
  value: unknown,
): AuthUserSetPermissionsMessage {
  return authUserSetPermissionsMessageSchema.parse(value);
}

export function parseUserSetStatusMessage(
  value: unknown,
): AuthUserSetStatusMessage {
  return authUserSetStatusMessageSchema.parse(value);
}

export function parseUserDeleteMessage(value: unknown): AuthUserDeleteMessage {
  return authUserDeleteMessageSchema.parse(value);
}

export function parseUsersListMessage(value: unknown): AuthUsersListMessage {
  return authUsersListMessageSchema.parse(value);
}

export function parseUsersByPermissionMessage(
  value: unknown,
): AuthUsersByPermissionMessage {
  return authUsersByPermissionMessageSchema.parse(value);
}

export function parseUsersByRoleMessage(value: unknown): AuthUsersByRoleMessage {
  return authUsersByRoleMessageSchema.parse(value);
}
