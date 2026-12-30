import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { errorEntry, errorMessage } from '@bkdash/common';

/**
 * The one place a service refusal becomes an HTTP status and a stable error
 * code (M2.11, M7.6). The services answer `{ ok: false, reason }`; the
 * reason IS the code the Flutter app branches on, so it travels in `code`
 * instead of being flattened into a status name.
 *
 * The mapping is deliberately boring: a missing row is 404, a
 * state/version/duplicate clash is 409, and every other business refusal
 * (invalid money, unknown item, insufficient stock) is 422 — the body was
 * syntactically fine, the request is not acceptable as made.
 */
const CONFLICT = new Set([
  'duplicate_sku',
  'duplicate_barcode',
  'duplicate_code',
  'duplicate_item',
  'duplicate_email',
  'duplicate_phone',
  'duplicate_user',
  'credit_limit_exceeded',
  'state_conflict',
  'returns_exist',
  'version_conflict',
  'sku_immutable',
  'unit_immutable',
  'not_draft',
  'not_confirmed',
  'not_failed',
  'already_voided',
  'payments_allocated',
  'already_opened',
  'entries_exist',
  'key_conflict',
  'request_in_progress',
  // hr (M5.4): a duplicate day, a period that is not DRAFT any more, an
  // advance or a wage already settled, and pay periods that overlap.
  'duplicate_record',
  'duplicate_period',
  // finance (M5.6): a second default for one currency, different code.
  'duplicate_default',
  'not_calculated',
  'not_approved',
  'already_paid',
  'already_applied',
  'already_cancelled',
  // An advance a payroll already recovered part of cannot be voided.
  'partially_recovered',
]);

const UNPROCESSABLE = new Set([
  'unknown_unit',
  'unknown_category',
  'unknown_item',
  'invalid_currency',
  'invalid_line',
  'invalid_amount',
  'invalid_fx_rate',
  'invalid_allocation',
  'allocation_exceeds_outstanding',
  'allocation_exceeds_payment',
  'invalid_movement',
  'image_required',
  'insufficient_stock',
  'nothing_to_restock',
  // hr (M5.4): a request that is well-formed but not acceptable.
  'unknown_worker',
  'missing_rate',
  'missing_fx_rate',
  'invalid_range',
  'invalid_period',
  // sales (M5.x): return and pricing refusals.
  'exceeds_sold_quantity',
  'missing_cost',
  'no_price_list',
  // finance (M5.6): the base currency has no quote of its own.
  'base_currency',
]);

/** `customer_not_found`, `record_not_found`, `item_not_found`, … */
function isNotFoundReason(reason: string): boolean {
  return reason === 'not_found' || reason.endsWith('_not_found');
}

/**
 * Throws the HttpException for `reason`. The exception body carries
 * `code: reason` so `AllExceptionsFilter` passes it through instead of
 * deriving a status name (`CONFLICT`, `VALIDATION_FAILED`).
 *
 * `message` overrides the catalog message only when a route has something
 * genuinely more specific to say; the code never changes.
 */
export function throwRefusal(reason: string, message?: string): never {
  const text = message ?? errorMessage(reason);
  // The catalog is the table of record: a code added there with a status is
  // mapped from it, so a new refusal never silently falls through to 422.
  const catalogued = errorEntry(reason)?.status;

  if (isNotFoundReason(reason) || catalogued === 404) {
    throw new NotFoundException({ code: reason, message: text });
  }
  if (catalogued === 403) {
    throw new ForbiddenException({ code: reason, message: text });
  }
  if (CONFLICT.has(reason) || catalogued === 409) {
    throw new ConflictException({ code: reason, message: text });
  }
  if (UNPROCESSABLE.has(reason) || catalogued === 422) {
    throw new UnprocessableEntityException({ code: reason, message: text });
  }
  if (catalogued === 503) {
    throw new ServiceUnavailableException({ code: reason, message: text });
  }
  // An unmapped reason is still a refusal, never a 500: 422 keeps the caller
  // from retrying a request the service will keep rejecting.
  throw new UnprocessableEntityException({ code: reason, message: text });
}
