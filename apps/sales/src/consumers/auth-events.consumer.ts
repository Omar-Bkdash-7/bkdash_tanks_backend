import {
  AUTH_USER_DELETED_EVENT,
  AUTH_USER_REGISTERED_EVENT,
  AUTH_USER_STATUS_CHANGED_EVENT,
  authUserDeletedDataSchema,
  authUserRegisteredDataSchema,
  authUserStatusChangedDataSchema,
  newEventId,
  type EventEnvelope,
} from '@bkdash/contracts';
import { IdempotentConsumer } from '@bkdash/outbox';
import type { RawSqlClient } from '@bkdash/outbox';
import type { ConfirmChannel } from 'amqplib';
import type { PrismaService } from '../prisma/prisma.service.js';

/** The queue pair sales reads auth's account events from (M4.3). */
export const SALES_AUTH_QUEUE = 'sales.auth';
export const SALES_AUTH_DLQ = 'sales.auth.dlq';

/**
 * Links accounts to customers, both directions of 08-sales.md rule 6:
 *
 * - `auth.user.registered.v1` → a `PENDING_APPROVAL` customer linked by
 *   `userId`, waiting for staff. The customer is RETAIL-priced by default;
 *   approval (the `sales.customers.approve` RPC) sets the type and the price
 *   list the staff member chooses. `fullName`, `email` and `phone` are copied
 *   from the account; the code is derived from the `userId`, so the insert is
 *   stable and `ON CONFLICT (user_id)` makes a second event a no-op.
 * - `auth.user.status-changed.v1` → SUSPENDED blocks an ACTIVE customer and
 *   ACTIVE unblocks a BLOCKED one. A `PENDING_APPROVAL` customer is left
 *   alone: activating the account is not staff approval of the registration,
 *   and a `MERGED` tombstone is never touched.
 * - `auth.user.deleted.v1` → the customer master row is anonymised in place:
 *   PII columns cleared, a non-PII name derived from the stable customer
 *   code, credit terms dropped and the row BLOCKED. Orders, invoices,
 *   payments and ledger entries are NOT touched — the financial history must
 *   survive the erasure (P0.8).
 *
 * `processed_messages` deduplicates a redelivery; both statements are
 * idempotent on their own too.
 */
export class AuthEventsConsumer extends IdempotentConsumer {
  constructor(
    channel: ConfirmChannel,
    options: { client: PrismaService; prefetch?: number },
  ) {
    super(channel, SALES_AUTH_QUEUE, SALES_AUTH_DLQ, {
      consumerName: 'sales-auth-events',
      client: options.client,
      prefetch: options.prefetch,
    });
  }

  /** `WEB-` + 12 hex of the account id: unique per user, stable across runs. */
  private static codeFor(userId: string): string {
    return `WEB-${userId.replaceAll('-', '').slice(-12).toUpperCase()}`;
  }

  protected async apply(
    tx: RawSqlClient,
    envelope: EventEnvelope,
  ): Promise<void> {
    if (envelope.type === AUTH_USER_REGISTERED_EVENT) {
      const data = authUserRegisteredDataSchema.parse(envelope.data);
      await tx.$executeRawUnsafe(
        `INSERT INTO customers
           (id, code, type, status, name, phone, email, user_id, updated_at)
         VALUES ($1::uuid, $2, 'RETAIL', 'PENDING_APPROVAL', $3, $4, $5, $6::uuid, now())
         ON CONFLICT (user_id) DO NOTHING`,
        newEventId(),
        AuthEventsConsumer.codeFor(data.userId),
        data.fullName,
        data.phone,
        data.email,
        data.userId,
      );
      return;
    }

    if (envelope.type === AUTH_USER_STATUS_CHANGED_EVENT) {
      const data = authUserStatusChangedDataSchema.parse(envelope.data);
      if (data.to !== 'SUSPENDED' && data.to !== 'ACTIVE') {
        return; // PENDING is not a customer state.
      }
      await tx.$executeRawUnsafe(
        `UPDATE customers
            SET status = CASE
                           WHEN $2::text = 'SUSPENDED' THEN 'BLOCKED'::"CustomerStatus"
                           ELSE 'ACTIVE'::"CustomerStatus"
                         END,
                updated_at = now()
          WHERE user_id = $1::uuid AND status IN ('ACTIVE', 'BLOCKED')`,
        data.userId,
        data.to,
      );
      return;
    }

    if (envelope.type === AUTH_USER_DELETED_EVENT) {
      const data = authUserDeletedDataSchema.parse(envelope.data);
      // In place, never a delete: every document points at this row. The
      // name keeps the customer CODE (business data, not PII) so two erased
      // rows stay distinguishable in a ledger screen.
      await tx.$executeRawUnsafe(
        `UPDATE customers
            SET name = 'Deleted customer ' || code,
                contact_name = NULL,
                phone = NULL,
                email = NULL,
                address = NULL,
                city = NULL,
                notes = NULL,
                tax_number = NULL,
                price_list_id = NULL,
                credit_limit_base = 0,
                payment_terms_days = NULL,
                status = 'BLOCKED'::"CustomerStatus",
                updated_at = now()
          WHERE user_id = $1::uuid AND status <> 'MERGED'`,
        data.userId,
      );
    }
  }

  static readonly patterns = [
    AUTH_USER_REGISTERED_EVENT,
    AUTH_USER_STATUS_CHANGED_EVENT,
    AUTH_USER_DELETED_EVENT,
  ] as const;
}
