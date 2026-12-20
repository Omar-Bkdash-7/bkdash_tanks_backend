import {
  SALES_CUSTOMER_APPROVED_EVENT,
  SALES_ORDER_REQUESTED_EVENT,
  salesCustomerApprovedDataSchema,
  salesOrderRequestedDataSchema,
  type EventEnvelope,
} from '@bkdash/contracts';
import {
  EventConsumer,
  type EventConsumerOptions,
} from '@bkdash/messaging';
import type { ConfirmChannel } from 'amqplib';
import type { NotificationService } from '../notification.service.js';
import type { StaffRecipients } from './staff-recipients.js';

/** The queue pair of the sales → notification events (M4.3). */
export const NOTIFICATION_SALES_QUEUE = 'notification.sales';
export const NOTIFICATION_SALES_DLQ = 'notification.sales.dlq';

/** The permission whose holders are alerted about a new customer order. */
export const ORDER_ALERT_PERMISSION = 'sales:write';

/**
 * The sales events the catalog sends to notification:
 *
 * - `sales.customer.approved.v1` (M4.3): the customer learns the account is
 *   usable;
 * - `sales.order.requested.v1` (M4.4): every staff member holding
 *   `sales:write` gets the new order, resolved from auth (11-notification.md
 *   rule 3). Auth answers with emails, not locales, so the staff alert uses
 *   the English template.
 *
 * The row is recorded before SMTP and deduplicated on
 * (source event, template, address) in `notifications`, so a redelivery after
 * a crash is one email per person; a failed send throws and rides the
 * EventConsumer delay-queue backoff (12-events.md retry policy) with the row
 * marked FAILED for review.
 */
export class SalesEventsConsumer extends EventConsumer {
  private readonly notifications: NotificationService;
  private readonly recipients: StaffRecipients;

  constructor(
    channel: ConfirmChannel,
    notifications: NotificationService,
    recipients: StaffRecipients,
    options?: EventConsumerOptions,
  ) {
    super(
      channel,
      NOTIFICATION_SALES_QUEUE,
      NOTIFICATION_SALES_DLQ,
      undefined,
      options,
    );
    this.notifications = notifications;
    this.recipients = recipients;
  }

  protected async handleEnvelope(envelope: EventEnvelope): Promise<void> {
    if (envelope.type === SALES_CUSTOMER_APPROVED_EVENT) {
      const data = salesCustomerApprovedDataSchema.parse(envelope.data);
      await this.notifications.deliver({
        template: 'CUSTOMER_APPROVED',
        locale: data.locale,
        toAddress: data.email,
        // Persisted for review, never rendered (the template shows no data).
        params: { customerId: data.customerId },
        sourceEventId: envelope.id,
        correlationId: envelope.correlationId,
      });
      return;
    }

    if (envelope.type === SALES_ORDER_REQUESTED_EVENT) {
      const data = salesOrderRequestedDataSchema.parse(envelope.data);
      const emails = await this.recipients.emails(ORDER_ALERT_PERMISSION);
      for (const email of emails) {
        await this.notifications.deliver({
          template: 'ORDER_REQUESTED',
          locale: 'en',
          toAddress: email,
          params: {
            orderNo: data.orderNo,
            customerName: data.customerName,
            total: data.total,
            currency: data.currency,
          },
          sourceEventId: envelope.id,
          correlationId: envelope.correlationId,
        });
      }
    }
  }

  static readonly patterns = [
    SALES_CUSTOMER_APPROVED_EVENT,
    SALES_ORDER_REQUESTED_EVENT,
  ] as const;
}
