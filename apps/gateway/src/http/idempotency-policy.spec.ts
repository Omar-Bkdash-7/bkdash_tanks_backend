import { describe, expect, it } from 'vitest';
import {
  IDEMPOTENCY_EXEMPTIONS,
  documentsIdempotencyHeader,
  idempotencyExemption,
  idempotencyHeader,
  isIdempotencyGuarded,
} from './idempotency-policy.js';

/**
 * The P0.1 decision table: every mutation is guarded unless it is one of the
 * named, reasoned exemptions. The route inventory test in the OpenAPI
 * generator asserts the same rule against the real document.
 */
describe('Idempotency-Key policy', () => {
  it('guards an unknown mutation by default', () => {
    expect(isIdempotencyGuarded('AnythingController_create')).toBe(true);
    expect(isIdempotencyGuarded('OrdersController_confirm')).toBe(true);
  });

  it('exempts only the reasoned auth/session and read-only routes', () => {
    expect(Object.keys(IDEMPOTENCY_EXEMPTIONS).sort()).toEqual([
      'AuthController_logout',
      'AuthController_refresh',
      'AuthController_register',
      'AuthController_requestOtp',
      'AuthController_verifyOtp',
      'StockController_availability',
    ]);
    for (const [operationId, reason] of Object.entries(
      IDEMPOTENCY_EXEMPTIONS,
    )) {
      expect(isIdempotencyGuarded(operationId)).toBe(false);
      expect(idempotencyExemption(operationId)).toBe(reason);
      expect(reason.trim().length).toBeGreaterThan(20);
    }
  });

  it('matches the whole operation id, never a substring', () => {
    expect(isIdempotencyGuarded('AuthController_login')).toBe(true);
    expect(isIdempotencyGuarded('NotAuthController_refresh')).toBe(true);
  });

  it('builds the documented 8–100 character header parameter', () => {
    const parameter = idempotencyHeader(false);
    expect(parameter).toMatchObject({
      name: 'Idempotency-Key',
      in: 'header',
      required: false,
      schema: {
        type: 'string',
        minLength: 8,
        maxLength: 100,
      },
    });
    expect(String(parameter.description)).toContain('key_conflict');
    expect(String(parameter.description)).toContain('request_in_progress');
  });

  it('sees an existing header case-insensitively, and ignores path refs', () => {
    expect(
      documentsIdempotencyHeader([
        { name: 'idempotency-key', in: 'header' },
        { $ref: '#/components/parameters/Idempotency' },
      ]),
    ).toBe(true);
    expect(
      documentsIdempotencyHeader([{ name: 'X-Other', in: 'header' }]),
    ).toBe(false);
    expect(documentsIdempotencyHeader(undefined)).toBe(false);
  });
});
