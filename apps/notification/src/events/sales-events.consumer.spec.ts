import { describe, expect, it } from 'vitest';
import type { ConfirmChannel } from 'amqplib';
import type { EventEnvelope } from '@bkdash/contracts';
import { SalesEventsConsumer } from './sales-events.consumer.js';
import type { StaffRecipients } from './staff-recipients.js';

const USER_ID = '0190f0aa-0000-7000-8000-0000000000a1';
const STAFF_USER_ID = '0190f0aa-0000-7000-8000-0000000000a2';
const ORDER_ID = '0190f0aa-0000-7000-8000-0000000000e1';
const INVOICE_ID = '0190f0aa-0000-7000-8000-0000000000e2';
const ITEM_ID = '0190f0aa-0000-7000-8000-0000000000e3';
const EVENT_ID = '0190f0aa-0000-7000-8000-0000000000c1';

function envelope(type: string, data: unknown): EventEnvelope {
  return {
    id: EVENT_ID,
    type,
    version: 1,
    producer: 'sales',
    occurredAt: '2026-12-20T10:00:00.000Z',
    correlationId: '0190f0aa-0000-7000-8000-0000000000d1',
    actor: { userId: STAFF_USER_ID },
    data,
  } as EventEnvelope;
}

interface DeliverCall {
  template: string;
  toAddress: string;
  params: Record<string, unknown>;
  locale: string;
}

interface PushCall {
  template: string;
  userId: string;
  params?: Record<string, unknown>;
  data: Record<string, string>;
}

function makeConsumer(): {
  consumer: SalesEventsConsumer;
  emails: DeliverCall[];
  pushes: PushCall[];
} {
  const emails: DeliverCall[] = [];
  const pushes: PushCall[] = [];
  const notifications = {
    deliver: async (request: DeliverCall) => {
      emails.push(request);
    },
    deliverPush: async (request: PushCall) => {
      pushes.push(request);
    },
  };
  const recipients: StaffRecipients = {
    emails: async () => ['ops@bkdash.test'],
    users: async (permission) =>
      permission === 'sales:write'
        ? [{ userId: STAFF_USER_ID, email: 'ops@bkdash.test', locale: 'en' }]
        : [],
    customers: async () => [{ userId: USER_ID, email: 'customer@example.com', locale: 'en' }],
  };
  const consumer = new SalesEventsConsumer(
    {} as ConfirmChannel,
    notifications as never,
    recipients,
  );
  return { consumer, emails, pushes };
}

async function handle(
  consumer: SalesEventsConsumer,
  event: EventEnvelope,
): Promise<void> {
  await (
    consumer as unknown as { handleEnvelope(e: EventEnvelope): Promise<void> }
  ).handleEnvelope(event);
}

describe('SalesEventsConsumer push events (P0.7)', () => {
  it('customer approval sends both the email and a customer push', async () => {
    const { consumer, emails, pushes } = makeConsumer();
    await handle(
      consumer,
      envelope('sales.customer.approved.v1', {
        customerId: '0190f0aa-0000-7000-8000-0000000000f1',
        userId: USER_ID,
        email: 'customer@example.com',
        locale: 'en',
      }),
    );

    expect(emails).toHaveLength(1);
    expect(emails[0]?.template).toBe('CUSTOMER_APPROVED');
    expect(pushes).toEqual([
      {
        template: 'CUSTOMER_APPROVED',
        userId: USER_ID,
        params: {},
        data: { type: 'CUSTOMER_APPROVED' },
        sourceEventId: EVENT_ID,
        correlationId: expect.any(String),
      },
    ]);
  });

  it('order requested alerts staff by email and push without order data', async () => {
    const { consumer, emails, pushes } = makeConsumer();
    await handle(
      consumer,
      envelope('sales.order.requested.v1', {
        orderId: ORDER_ID,
        orderNo: 'SO-2026-000001',
        customerName: 'Al Noor Trading',
        total: '100.00',
        currency: 'USD',
      }),
    );

    expect(emails[0]?.params).toMatchObject({
      customerName: 'Al Noor Trading',
    });
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatchObject({
      template: 'ORDER_REQUESTED',
      userId: STAFF_USER_ID,
      params: {},
      data: { type: 'ORDER_REQUESTED', orderId: ORDER_ID },
    });
    expect(JSON.stringify(pushes[0])).not.toContain('SO-2026-000001');
    expect(JSON.stringify(pushes[0])).not.toContain('100.00');
    expect(JSON.stringify(pushes[0])).not.toContain('Al Noor');
    expect(JSON.stringify(pushes[0])).not.toContain('@');
  });

  it('order confirmed and cancelled push the linked customer when userId is present', async () => {
    const { consumer, pushes } = makeConsumer();
    await handle(
      consumer,
      envelope('sales.order.confirmed.v1', {
        orderId: ORDER_ID,
        customerId: '0190f0aa-0000-7000-8000-0000000000f1',
        userId: USER_ID,
        lines: [{ lineId: ITEM_ID, itemId: ITEM_ID, quantity: '1' }],
      }),
    );
    await handle(
      consumer,
      envelope('sales.order.cancelled.v1', {
        orderId: ORDER_ID,
        userId: USER_ID,
        reason: null,
      }),
    );

    expect(pushes.map((push) => push.data.status)).toEqual([
      'CONFIRMED',
      'CANCELLED',
    ]);
    expect(pushes[0]?.params).toEqual({ status: 'CONFIRMED' });
    expect(pushes[1]?.params).toEqual({ status: 'CANCELLED' });
    expect(JSON.stringify(pushes)).not.toContain('SO-2026-000001');
  });

  it('an order event without userId sends no push (additive contract)', async () => {
    const { consumer, pushes } = makeConsumer();
    await handle(
      consumer,
      envelope('sales.order.confirmed.v1', {
        orderId: ORDER_ID,
        customerId: '0190f0aa-0000-7000-8000-0000000000f1',
        lines: [{ lineId: ITEM_ID, itemId: ITEM_ID, quantity: '1' }],
      }),
    );
    expect(pushes).toHaveLength(0);
  });

  it('a new finished item notifies active customers; internal items are ignored', async () => {
    const { consumer, pushes } = makeConsumer();
    const itemEvent = (changeType: string, type: string) =>
      envelope('inventory.item.changed.v1', {
        itemId: ITEM_ID,
        changeType,
        sku: 'TANK-1000',
        name: 'Tank 1000 L',
        type,
        unitCode: 'PCS',
      });

    await handle(consumer, itemEvent('CREATED', 'RAW_MATERIAL'));
    await handle(consumer, itemEvent('CREATED', 'CONSUMABLE'));
    await handle(consumer, itemEvent('UPDATED', 'FINISHED_GOOD'));
    expect(pushes).toHaveLength(0);

    await handle(consumer, itemEvent('CREATED', 'FINISHED_GOOD'));
    expect(pushes).toEqual([
      {
        template: 'ITEM_CREATED',
        userId: USER_ID,
        params: {},
        data: { type: 'ITEM_CREATED', itemId: ITEM_ID },
        sourceEventId: EVENT_ID,
        correlationId: expect.any(String),
      },
    ]);
  });

  it('a rejected sales invoice push goes to staff; other rejections are ignored', async () => {
    const { consumer, pushes } = makeConsumer();
    const rejected = (sourceType: string) =>
      envelope('inventory.movements-rejected.v1', {
        sourceType,
        sourceId: INVOICE_ID,
        reasons: [{ itemId: ITEM_ID, requested: '2', available: '0' }],
      });

    await handle(consumer, rejected('PURCHASE_INVOICE'));
    expect(pushes).toHaveLength(0);

    await handle(consumer, rejected('SALES_INVOICE'));
    expect(pushes).toEqual([
      {
        template: 'INVOICE_REJECTED',
        userId: STAFF_USER_ID,
        params: {},
        data: { type: 'INVOICE_REJECTED', invoiceId: INVOICE_ID },
        sourceEventId: EVENT_ID,
        correlationId: expect.any(String),
      },
    ]);
  });
});
