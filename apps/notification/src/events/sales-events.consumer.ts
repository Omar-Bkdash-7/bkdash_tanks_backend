import {
  INVENTORY_ITEM_CHANGED_EVENT,
  INVENTORY_MOVEMENTS_REJECTED_EVENT,
  SALES_CUSTOMER_APPROVED_EVENT,
  SALES_ORDER_CANCELLED_EVENT,
  SALES_ORDER_CONFIRMED_EVENT,
  SALES_ORDER_REQUESTED_EVENT,
  inventoryItemChangedDataSchema,
  inventoryMovementsRejectedDataSchema,
  salesCustomerApprovedDataSchema,
  salesOrderCancelledDataSchema,
  salesOrderConfirmedDataSchema,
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
/** The queue pair of the inventory → notification events. */
export const NOTIFICATION_INVENTORY_QUEUE = 'notification.inventory';
export const NOTIFICATION_INVENTORY_DLQ = 'notification.inventory.dlq';

/** The permission whose holders are alerted about a new customer order. */
export const ORDER_ALERT_PERMISSION = 'sales:write';

/**
 * The sales/inventory events the catalog sends to notification:
 *
 * - `sales.customer.approved.v1` (M4.3): the customer learns the account is
 *   usable (e-mail + push, P0.7);
 * - `sales.order.requested.v1` (M4.4): every staff member holding
 *   `sales:write` gets the new order (e-mail + push), resolved from auth
 *   (11-notification.md rule 3);
 * - `sales.order.confirmed.v1` / `sales.order.cancelled.v1` (P0.7): the
 *   linked customer gets a status push when the event carries their auth id;
 * - `inventory.movements-rejected.v1` for a `SALES_INVOICE` (P0.7): staff
 *   holding `sales:write` learn an invoice could not be posted;
 * - `inventory.item.changed.v1` with `CREATED` for a `FINISHED_GOOD`: every
 *   ACTIVE customer gets a push that a new item is in the catalogue; raw
 *   materials, consumables and traded goods are internal and never notified.
 *
 * Push payloads carry ids, types and order status only; no order number,
 * total or customer details leave the e-mail channel. The row is recorded before
 * SMTP/FCM and deduplicated on (source event, template, address) in
 * `notifications`, so a redelivery after a crash is one send per recipient.
 * E-mail failures throw and ride the EventConsumer retry backoff; push is
 * best-effort and never blocks the e-mail or the source event.
 */
export class SalesEventsConsumer extends EventConsumer {
  private readonly notifications: NotificationService;
  private readonly recipients: StaffRecipients;

  constructor(
    channel: ConfirmChannel,
    notifications: NotificationService,
    recipients: StaffRecipients,
    options?: EventConsumerOptions,
    queue: string = NOTIFICATION_SALES_QUEUE,
    dlq: string = NOTIFICATION_SALES_DLQ,
  ) {
    super(channel, queue, dlq, undefined, options);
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
      await this.notifications.deliverPush({
        template: 'CUSTOMER_APPROVED',
        userId: data.userId,
        params: {},
        data: { type: 'CUSTOMER_APPROVED' },
        sourceEventId: envelope.id,
        correlationId: envelope.correlationId,
      });
      return;
    }

    if (envelope.type === SALES_ORDER_REQUESTED_EVENT) {
      const data = salesOrderRequestedDataSchema.parse(envelope.data);
      const recipients = (await this.recipients.users?.(ORDER_ALERT_PERMISSION)) ?? [];
      const targets =
        recipients.length > 0
          ? recipients
          : (await this.recipients.emails(ORDER_ALERT_PERMISSION)).map(
              (email) => ({ userId: undefined, email }),
            );
      for (const recipient of targets) {
        await this.notifications.deliver({
          template: 'ORDER_REQUESTED',
          locale: 'en',
          toAddress: recipient.email,
          params: {
            orderNo: data.orderNo,
            customerName: data.customerName,
            total: data.total,
            currency: data.currency,
          },
          sourceEventId: envelope.id,
          correlationId: envelope.correlationId,
        });
        if (recipient.userId === undefined) continue;
        await this.notifications.deliverPush({
          template: 'ORDER_REQUESTED',
          userId: recipient.userId,
          // No order number, total or customer data in the push.
          params: {},
          data: { type: 'ORDER_REQUESTED', orderId: data.orderId },
          sourceEventId: envelope.id,
          correlationId: envelope.correlationId,
        });
      }
      return;
    }

    if (envelope.type === SALES_ORDER_CONFIRMED_EVENT) {
      const data = salesOrderConfirmedDataSchema.parse(envelope.data);
      if (data.userId === undefined) {
        return;
      }
      await this.notifications.deliverPush({
        template: 'ORDER_STATUS_CHANGED',
        userId: data.userId,
        params: { status: 'CONFIRMED' },
        data: {
          type: 'ORDER_STATUS_CHANGED',
          orderId: data.orderId,
          status: 'CONFIRMED',
        },
        sourceEventId: envelope.id,
        correlationId: envelope.correlationId,
      });
      return;
    }

    if (envelope.type === SALES_ORDER_CANCELLED_EVENT) {
      const data = salesOrderCancelledDataSchema.parse(envelope.data);
      if (data.userId === undefined) {
        return;
      }
      await this.notifications.deliverPush({
        template: 'ORDER_STATUS_CHANGED',
        userId: data.userId,
        params: { status: 'CANCELLED' },
        data: {
          type: 'ORDER_STATUS_CHANGED',
          orderId: data.orderId,
          status: 'CANCELLED',
        },
        sourceEventId: envelope.id,
        correlationId: envelope.correlationId,
      });
      return;
    }

    if (envelope.type === INVENTORY_ITEM_CHANGED_EVENT) {
      const data = inventoryItemChangedDataSchema.parse(envelope.data);
      if (data.changeType !== 'CREATED' || data.type !== 'FINISHED_GOOD') {
        return;
      }
      const customers = (await this.recipients.customers?.()) ?? [];
      for (const customer of customers) {
        await this.notifications.deliverPush({
          template: 'ITEM_CREATED',
          userId: customer.userId,
          params: {},
          data: { type: 'ITEM_CREATED', itemId: data.itemId },
          sourceEventId: envelope.id,
          correlationId: envelope.correlationId,
        });
      }
      return;
    }

    if (envelope.type === INVENTORY_MOVEMENTS_REJECTED_EVENT) {
      const data = inventoryMovementsRejectedDataSchema.parse(envelope.data);
      if (data.sourceType !== 'SALES_INVOICE') {
        return;
      }
      const recipients = (await this.recipients.users?.(ORDER_ALERT_PERMISSION)) ?? [];
      for (const recipient of recipients) {
        await this.notifications.deliverPush({
          template: 'INVOICE_REJECTED',
          userId: recipient.userId,
          params: {},
          data: { type: 'INVOICE_REJECTED', invoiceId: data.sourceId },
          sourceEventId: envelope.id,
          correlationId: envelope.correlationId,
        });
      }
    }
  }

  static readonly salesPatterns = [
    SALES_CUSTOMER_APPROVED_EVENT,
    SALES_ORDER_REQUESTED_EVENT,
    SALES_ORDER_CONFIRMED_EVENT,
    SALES_ORDER_CANCELLED_EVENT,
  ] as const;

  static readonly patterns = [
    ...SalesEventsConsumer.salesPatterns,
    INVENTORY_MOVEMENTS_REJECTED_EVENT,
    INVENTORY_ITEM_CHANGED_EVENT,
  ] as const;
}
