import type { ParameterObject } from '@nestjs/swagger';
import {
  IDEMPOTENCY_KEY_HEADER,
  IDEMPOTENCY_KEY_MAX,
  IDEMPOTENCY_KEY_MIN,
} from './idempotency-key.js';

/**
 * The one decision table for `Idempotency-Key` coverage (P0.1).
 *
 * The runtime guard and the OpenAPI generator both read this module, so the
 * contract cannot claim a header the gateway does not honour, and the gateway
 * cannot honour a header the contract does not publish. The default is
 * GUARDED: a new POST/PUT/PATCH/DELETE is covered the day it is added, and the
 * route inventory test fails until it is either covered or given an exemption
 * here with a real reason.
 *
 * Auth/session routes are the exception the security model requires: their
 * answers carry single-use credentials (access/refresh tokens, OTP verdicts)
 * that must never be replayed from a shared cache, and auth already owns the
 * uniqueness of registration and the OTP rate limit. The stock availability
 * "POST" is a read: it writes nothing, so there is nothing to replay.
 */
export const IDEMPOTENCY_EXEMPTIONS: Readonly<Record<string, string>> = {
  AuthController_logout:
    'Revokes the current session; a replay would hand back an answer for a session that is already gone.',
  AuthController_requestOtp:
    'Sends a one-time code and is rate-limited by auth; caching the answer would hide a new send.',
  AuthController_verifyOtp:
    'Mints the token pair; a cached token is a credential leak, and a second verify must rotate its own session.',
  AuthController_refresh:
    'Rotates a single-use refresh token; replaying the first pair would resurrect a rotated credential.',
  AuthController_register:
    'Creates the account and returns its first token pair; auth owns the unique-identity refusal and the session issuance.',
  StockController_availability:
    'POST is the query verb here: it reads stock and writes nothing, so there is no state to replay.',
};

/** The methods whose requests can change server state. */
export const IDEMPOTENT_METHODS: ReadonlySet<string> = new Set([
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
]);

/** The reason an operation is exempt, or undefined when it is guarded. */
export function idempotencyExemption(operationId: string): string | undefined {
  return IDEMPOTENCY_EXEMPTIONS[operationId];
}

/**
 * Whether the gateway must apply the replay guard to this operation. Unknown
 * operations are GUARDED (fail safe): a new mutation gets the guarantee
 * without an opt-in list to forget.
 */
export function isIdempotencyGuarded(operationId: string): boolean {
  return idempotencyExemption(operationId) === undefined;
}

/** The description every generated header parameter carries. */
export const IDEMPOTENCY_HEADER_DESCRIPTION =
  'Send one on every write. The same key with the same body replays the first ' +
  'answer instead of performing the write twice; the same key with a ' +
  'different body is 409 key_conflict; an identical request still running is ' +
  '409 request_in_progress. 8–100 characters, unique per user intent. ' +
  'Auth/session routes and the read-only stock-availability POST are exempt.';

/** The OpenAPI parameter for a mutation that does not already declare one. */
export function idempotencyHeader(required: boolean): ParameterObject {
  return {
    name: IDEMPOTENCY_KEY_HEADER,
    in: 'header',
    required,
    description: IDEMPOTENCY_HEADER_DESCRIPTION,
    schema: {
      type: 'string',
      minLength: IDEMPOTENCY_KEY_MIN,
      maxLength: IDEMPOTENCY_KEY_MAX,
      example: 'order-confirm-018f0000-c1',
    },
  };
}

/**
 * True when an operation already documents the header (the hand-written
 * `@ApiHeader` of the sales/procurement money routes). Those keep their own
 * `required` flag and wording; the convention must not add a duplicate.
 */
export function documentsIdempotencyHeader(
  parameters: ReadonlyArray<unknown> | undefined,
): boolean {
  return (parameters ?? []).some((parameter) => {
    if (typeof parameter !== 'object' || parameter === null) return false;
    const candidate = parameter as {
      $ref?: unknown;
      in?: unknown;
      name?: unknown;
    };
    return (
      candidate.$ref === undefined &&
      candidate.in === 'header' &&
      typeof candidate.name === 'string' &&
      candidate.name.toLowerCase() === IDEMPOTENCY_KEY_HEADER.toLowerCase()
    );
  });
}
