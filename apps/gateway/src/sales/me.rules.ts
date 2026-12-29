import type { CustomerSnapshot } from '@bkdash/contracts';
import { throwRefusal } from '../http/refusals.js';

/**
 * The `/me/*` state matrix (P0.5), executed rather than described.
 *
 * The controller routes read these helpers; the state-matrix test drives the
 * SAME functions, so the published table and the served refusals cannot drift
 * apart. They are pure rules over the customer snapshot, with no HTTP state.
 */

export type Provisioning = 'PENDING' | 'READY';

/**
 * The four states the `/me/*` surface distinguishes (P0.5). `MERGED` shares
 * the `BLOCKED` row: both are tombstones for ordering purposes.
 */
export type CustomerState = 'NOT_PROVISIONED' | 'PENDING_APPROVAL' | 'ACTIVE' | 'BLOCKED';

/**
 * `provisioning` answers ONE question: does the sales customer record exist?
 *
 * It deliberately does not fold in approval. A record that exists but waits
 * for staff is provisioned — the app must show "pending approval", not
 * "setting up your account" — and a `BLOCKED` record is provisioned too. The
 * approval axis already travels in `customer.status`; duplicating it here
 * would make `BLOCKED` look like a provisioning failure forever.
 *
 * The app reads the pair:
 *
 *   PENDING + customer null          → not provisioned yet; retry with backoff
 *   READY + status PENDING_APPROVAL  → waiting for staff approval
 *   READY + status ACTIVE            → usable
 *   READY + status BLOCKED           → blocked; contact support
 */
export function provisioningOf(customer: Pick<CustomerSnapshot, 'status'> | null): Provisioning {
  return customer === null ? 'PENDING' : 'READY';
}

/** The matrix row for a customer, `NOT_PROVISIONED` when there is none. */
export function customerStateOf(customer: Pick<CustomerSnapshot, 'status'> | null): CustomerState {
  if (customer === null) return 'NOT_PROVISIONED';
  switch (customer.status) {
    case 'ACTIVE':
      return 'ACTIVE';
    case 'PENDING_APPROVAL':
      return 'PENDING_APPROVAL';
    default:
      // BLOCKED and the MERGED tombstone refuse the same things.
      return 'BLOCKED';
  }
}

/**
 * The read column of the matrix: every scoped `/me/*` route needs a customer
 * to scope to, and answers `404 not_found` without one. A pending or blocked
 * customer still READS their own data — refusal lives on the write routes.
 */
export function requireCustomer(customer: CustomerSnapshot | null): CustomerSnapshot {
  if (customer === null) {
    throwRefusal('not_found', 'no customer account is linked to this user');
  }
  return customer;
}

/**
 * The write column: placing an order needs an `ACTIVE` customer, and answers
 * `409 customer_inactive` otherwise. The sales service re-checks this (it is
 * the owner of the rule); doing it here too means the app gets the refusal
 * without a service round trip and the matrix has one executable source.
 */
export function assertOrderable(customer: Pick<CustomerSnapshot, 'status'>): void {
  if (customer.status !== 'ACTIVE') {
    throwRefusal('customer_inactive');
  }
}

/**
 * Order fields a CUSTOMER_APP order may not set (P0.5).
 *
 * They are the server's: the official rate, the factory day, the discount,
 * the tax, the delivery fee and the staff note. Because the body schema still
 * declares them, sending one is a `422 forbidden_field` that NAMES the field —
 * the mistake the client should see — instead of a silently dropped value the
 * customer believes was applied (the audit's highest-risk gap), or a 400 about
 * the object's shape.
 *
 * The line-level `discountAmount` is refused the same way. A line `unitPrice`
 * stays available to a caller holding `sales:override-price`; without it the
 * route already answers 403.
 */
const CUSTOMER_FORBIDDEN_ORDER_FIELDS = [
  'fxRate',
  'conversionRate',
  'orderDate',
  'discountAmount',
  'taxAmount',
  'deliveryFee',
  'internalNote',
] as const;

/** The forbidden fields present in a raw request body, in declaration order. */
export function forbiddenOrderFields(raw: unknown): string[] {
  if (raw === null || typeof raw !== 'object') return [];
  const body = raw as Record<string, unknown>;
  return CUSTOMER_FORBIDDEN_ORDER_FIELDS.filter((field) => field in body);
}
