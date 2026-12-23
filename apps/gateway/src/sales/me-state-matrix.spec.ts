import { describe, expect, it } from 'vitest';
import type { HttpException } from '@nestjs/common';
import type { CustomerSnapshot } from '@bkdash/contracts';
import {
  assertOrderable,
  customerStateOf,
  provisioningOf,
  requireCustomer,
  type CustomerState,
} from './me.rules.js';

/**
 * The `/me/*` state matrix (P0.5), executed rather than described.
 *
 * `docs/api/openapi.md` publishes a table of what each route answers in each of
 * the four customer states. A table in a document drifts; this test drives the
 * SAME two guards the controller uses (`requireCustomer` for the scoped routes,
 * `assertOrderable` for placing an order), so a change to either one fails by
 * naming the cell.
 */

/** Only the field the guards read; the rest of the snapshot is irrelevant here. */
function customerWith(status: string): CustomerSnapshot {
  return { status } as unknown as CustomerSnapshot;
}

interface Row {
  readonly state: CustomerState;
  readonly customer: CustomerSnapshot | null;
  /** What every scoped read answers (catalog, orders, order, statement). */
  readonly read: 'OK' | string;
  /** What placing an order answers. */
  readonly createOrder: 'OK' | string;
  /** What cancelling an existing order answers (customer status does not gate it). */
  readonly cancel: 'OK' | string;
  readonly provisioning: 'PENDING' | 'READY';
}

/**
 * The table from docs/api/openapi.md, cell for cell. The refusal strings are
 * error CATALOGUE codes, not HTTP status names.
 */
const MATRIX: readonly Row[] = [
  {
    state: 'NOT_PROVISIONED',
    customer: null,
    read: 'not_found',
    createOrder: 'not_found',
    cancel: 'not_found',
    provisioning: 'PENDING',
  },
  {
    state: 'PENDING_APPROVAL',
    customer: customerWith('PENDING_APPROVAL'),
    read: 'OK',
    createOrder: 'customer_inactive',
    cancel: 'OK',
    provisioning: 'READY',
  },
  {
    state: 'ACTIVE',
    customer: customerWith('ACTIVE'),
    read: 'OK',
    createOrder: 'OK',
    cancel: 'OK',
    provisioning: 'READY',
  },
  {
    state: 'BLOCKED',
    customer: customerWith('BLOCKED'),
    read: 'OK',
    createOrder: 'customer_inactive',
    cancel: 'OK',
    provisioning: 'READY',
  },
];

/** Runs `check` and turns a refusal into its catalogue code. */
function outcomeOf(check: () => void): string {
  try {
    check();
    return 'OK';
  } catch (error) {
    const body = (error as HttpException).getResponse() as { code?: string };
    return body.code ?? 'uncatalogued';
  }
}

describe('the /me/* state matrix', () => {
  for (const row of MATRIX) {
    describe(`${row.state}`, () => {
      it('reports the provisioning state the app branches on', () => {
        expect(provisioningOf(row.customer)).toBe(row.provisioning);
        expect(customerStateOf(row.customer)).toBe(row.state);
      });

      it(`answers scoped reads with ${row.read}`, () => {
        expect(outcomeOf(() => void requireCustomer(row.customer))).toBe(row.read);
      });

      it(`answers placing an order with ${row.createOrder}`, () => {
        const outcome = outcomeOf(() => {
          const customer = requireCustomer(row.customer);
          assertOrderable(customer);
        });
        expect(outcome).toBe(row.createOrder);
      });

      it(`answers cancelling with ${row.cancel}`, () => {
        // Cancelling is scoped but NOT gated on customer status: the order's
        // own state decides, which is the cancellation route's job.
        expect(outcomeOf(() => void requireCustomer(row.customer))).toBe(row.cancel);
      });
    });
  }

  it('treats the MERGED tombstone as the blocked row', () => {
    expect(customerStateOf(customerWith('MERGED'))).toBe('BLOCKED');
    expect(outcomeOf(() => assertOrderable(customerWith('MERGED')))).toBe('customer_inactive');
  });

  it('refuses an order with the catalogue code, not an ad-hoc one', () => {
    let status = 0;
    try {
      assertOrderable(customerWith('PENDING_APPROVAL'));
    } catch (error) {
      status = (error as HttpException).getStatus();
    }
    // customer_inactive is a 409: the request is valid, the account is not.
    expect(status).toBe(409);
  });

  it('scopes a not-provisioned read to not_found, never to a foreign customer', () => {
    let status = 0;
    try {
      requireCustomer(null);
    } catch (error) {
      status = (error as HttpException).getStatus();
    }
    expect(status).toBe(404);
  });
});
