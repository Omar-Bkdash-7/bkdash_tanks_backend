import { describe, expect, it } from 'vitest';
import { pushSendFailuresTotal } from '@bkdash/common';
import type { Logger } from 'pino';
import { NotificationService } from '../notification.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import {
  DisabledPushSender,
  isPermanentPushTokenError,
  type PushMessage,
  type PushSender,
} from './push-sender.js';
import { renderPush } from './push-templates.js';

interface DeviceRow {
  id: string;
  userId: string;
  token: string;
  locale: 'ar' | 'en';
  pushEnabled: boolean;
}

interface NotificationRow {
  id: string;
  channel: string;
  template: string;
  locale: string;
  toAddress: string;
  toUserId: string | null;
  params: unknown;
  status: string;
  attempts: number;
  lastError: string | null;
  providerMessageId: string | null;
  sourceEventId: string | null;
  correlationId: string | null;
}

const USER_ID = '0190f0aa-0000-7000-8000-0000000000a1';
const OTHER_USER_ID = '0190f0aa-0000-7000-8000-0000000000a2';
const DEVICE_A = '0190f0aa-0000-7000-8000-0000000000b1';
const DEVICE_B = '0190f0aa-0000-7000-8000-0000000000b2';

function makeLogger(): Logger & { lines: Array<{ obj: object; msg: string }> } {
  const lines: Array<{ obj: object; msg: string }> = [];
  const push = (level: string) => (obj: object, msg?: string): unknown => {
    lines.push({ obj, msg: msg ?? level });
    return obj;
  };
  return {
    lines,
    debug: push('debug'),
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
  } as unknown as Logger & { lines: Array<{ obj: object; msg: string }> };
}

function makeDb(devices: DeviceRow[]): {
  db: PrismaService;
  rows: Map<string, NotificationRow>;
  deletes: Array<{ where: Record<string, unknown> }>;
  deviceUpdates: Array<{
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }>;
} {
  let nextId = 1;
  const rows = new Map<string, NotificationRow>();
  const deletes: Array<{ where: Record<string, unknown> }> = [];
  const deviceUpdates: Array<{
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }> = [];
  const db = {
    device: {
      findMany: async (args: {
        where: { userId: string; pushEnabled: boolean };
      }) =>
        devices.filter(
          (device) =>
            device.userId === args.where.userId &&
            device.pushEnabled === args.where.pushEnabled,
        ),
      updateMany: async (args: {
        where: { id?: string };
        data: { pushEnabled?: boolean };
      }) => {
        deviceUpdates.push(args);
        let count = 0;
        for (const device of devices) {
          if (args.where.id === undefined || device.id === args.where.id) {
            if (args.data.pushEnabled !== undefined) {
              device.pushEnabled = args.data.pushEnabled;
            }
            count += 1;
          }
        }
        return { count };
      },
      deleteMany: async (args: { where: Record<string, unknown> }) => {
        deletes.push(args);
        return { count: 1 };
      },
    },
    notification: {
      findFirst: async (args: {
        where: {
          channel?: string;
          template: string;
          toAddress: string;
          sourceEventId: string | null;
        };
      }) => {
        for (const row of rows.values()) {
          if (
            (args.where.channel === undefined ||
              row.channel === args.where.channel) &&
            row.template === args.where.template &&
            row.toAddress === args.where.toAddress &&
            row.sourceEventId === args.where.sourceEventId
          ) {
            return { id: row.id, status: row.status };
          }
        }
        return null;
      },
      create: async (args: { data: Partial<NotificationRow> }) => {
        const row: NotificationRow = {
          id: `row-${nextId++}`,
          channel: args.data.channel ?? 'EMAIL',
          template: args.data.template ?? '',
          locale: args.data.locale ?? 'ar',
          toAddress: args.data.toAddress ?? '',
          toUserId: args.data.toUserId ?? null,
          params: args.data.params,
          status: args.data.status ?? 'QUEUED',
          attempts: args.data.attempts ?? 0,
          lastError: null,
          providerMessageId: null,
          sourceEventId: args.data.sourceEventId ?? null,
          correlationId: args.data.correlationId ?? null,
        };
        rows.set(row.id, row);
        return { id: row.id, attempts: row.attempts };
      },
      update: async (args: {
        where: { id: string };
        data: Partial<NotificationRow> & { attempts?: { increment: number } };
      }) => {
        const row = rows.get(args.where.id);
        if (!row) throw new Error('row not found');
        const d = args.data;
        if (d.attempts?.increment) row.attempts += d.attempts.increment;
        for (const key of [
          'status',
          'lastError',
          'providerMessageId',
          'sentAt',
        ] as const) {
          if (key in d) {
            (row as unknown as Record<string, unknown>)[key] = (
              d as Record<string, unknown>
            )[key];
          }
        }
        return { id: row.id, attempts: row.attempts };
      },
    },
  };
  return {
    db: db as unknown as PrismaService,
    rows,
    deletes,
    deviceUpdates,
  };
}

function makeSender(overrides: Partial<PushSender> = {}): PushSender & {
  calls: PushMessage[];
} {
  const calls: PushMessage[] = [];
  return {
    enabled: true,
    calls,
    send: async (message: PushMessage) => {
      calls.push(message);
      return { providerMessageId: 'fcm-message-1' };
    },
    ...overrides,
  };
}

const mailer = {} as never;

async function pushFailures(template: string, reason: string): Promise<number> {
  const metric = await pushSendFailuresTotal.get();
  return metric.values
    .filter(
      (value) =>
        value.labels.template === template && value.labels.reason === reason,
    )
    .reduce((sum, value) => sum + value.value, 0);
}

describe('NotificationService push (P0.7, fake provider)', () => {
  it('sends only to enabled devices and records a PUSH ledger row without the token', async () => {
    const { db, rows } = makeDb([
      {
        id: DEVICE_A,
        userId: USER_ID,
        token: 'fcm-token-secret-a',
        locale: 'ar',
        pushEnabled: true,
      },
      {
        id: DEVICE_B,
        userId: USER_ID,
        token: 'fcm-token-secret-b',
        locale: 'en',
        pushEnabled: false,
      },
      {
        id: '0190f0aa-0000-7000-8000-0000000000b3',
        userId: OTHER_USER_ID,
        token: 'fcm-token-secret-c',
        locale: 'en',
        pushEnabled: true,
      },
    ]);
    const sender = makeSender();
    const logger = makeLogger();
    const service = new NotificationService(db, mailer, logger, sender);

    await service.deliverPush({
      template: 'CUSTOMER_APPROVED',
      userId: USER_ID,
      data: { type: 'CUSTOMER_APPROVED' },
      sourceEventId: '0190f0aa-0000-7000-8000-0000000000c1',
      correlationId: '0190f0aa-0000-7000-8000-0000000000d1',
    });

    expect(sender.calls).toHaveLength(1);
    expect(sender.calls[0]).toMatchObject({
      token: 'fcm-token-secret-a',
      data: { type: 'CUSTOMER_APPROVED' },
      title: 'تم اعتماد حسابك',
    });

    expect(rows.size).toBe(1);
    const row = [...rows.values()][0];
    expect(row.channel).toBe('PUSH');
    expect(row.toAddress).toBe(DEVICE_A); // device id, not the FCM token
    expect(row.toUserId).toBe(USER_ID);
    expect(row.status).toBe('SENT');
    expect(row.providerMessageId).toBe('fcm-message-1');
    expect(JSON.stringify(row)).not.toContain('fcm-token-secret-a');
    expect(JSON.stringify(logger.lines)).not.toContain('fcm-token-secret-a');
  });

  it('puts no customer-linked data in an order push payload (only id and type)', async () => {
    const { db } = makeDb([
      {
        id: DEVICE_A,
        userId: USER_ID,
        token: 'fcm-token-a',
        locale: 'en',
        pushEnabled: true,
      },
    ]);
    const sender = makeSender();
    const service = new NotificationService(db, mailer, makeLogger(), sender);

    await service.deliverPush({
      template: 'ORDER_REQUESTED',
      userId: USER_ID,
      params: {},
      data: {
        type: 'ORDER_REQUESTED',
        orderId: '0190f0aa-0000-7000-8000-0000000000e1',
      },
    });

    const push = sender.calls[0]!;
    expect(push.title).toBe('New order');
    expect(push.body).toBe('A new order needs review.');
    expect(JSON.stringify(push)).not.toContain('SO-2026-000001');
    expect(JSON.stringify(push)).not.toContain('Al Noor');
    expect(JSON.stringify(push)).not.toContain('@');
    expect(push.data).toEqual({
      type: 'ORDER_REQUESTED',
      orderId: '0190f0aa-0000-7000-8000-0000000000e1',
    });
  });

  it('rejects customer-linked fields in params or data before any provider call', async () => {
    const { db, rows } = makeDb([
      {
        id: DEVICE_A,
        userId: USER_ID,
        token: 'fcm-token-a',
        locale: 'en',
        pushEnabled: true,
      },
    ]);
    const sender = makeSender();
    const service = new NotificationService(db, mailer, makeLogger(), sender);

    for (const params of [
      { orderNo: 'SO-1' },
      { total: '100.00' },
      { currency: 'USD' },
      { customerName: 'Al Noor' },
    ]) {
      await expect(
        service.deliverPush({
          template: 'ORDER_REQUESTED',
          userId: USER_ID,
          params,
          data: { type: 'ORDER_REQUESTED' },
        }),
      ).rejects.toThrow(/must not contain customer-linked field/);
    }
    await expect(
      service.deliverPush({
        template: 'CUSTOMER_APPROVED',
        userId: USER_ID,
        data: { type: 'CUSTOMER_APPROVED', email: 'customer@example.com' },
      }),
    ).rejects.toThrow(/must not contain customer-linked field/);

    expect(sender.calls).toHaveLength(0);
    expect(rows.size).toBe(0);
  });

  it('marks a permanently failed device FAILED, disables it, and still sends to the other devices', async () => {
    const devices: DeviceRow[] = [
      {
        id: DEVICE_A,
        userId: USER_ID,
        token: 'fcm-bad',
        locale: 'en',
        pushEnabled: true,
      },
      {
        id: DEVICE_B,
        userId: USER_ID,
        token: 'fcm-good',
        locale: 'en',
        pushEnabled: true,
      },
    ];
    const { db, rows, deviceUpdates } = makeDb(devices);
    const calls: PushMessage[] = [];
    const sender: PushSender = {
      enabled: true,
      send: async (message) => {
        calls.push(message);
        if (message.token === 'fcm-bad') {
          throw new Error('messaging/registration-token-not-registered');
        }
        return { providerMessageId: 'fcm-ok' };
      },
    };
    const logger = makeLogger();
    const service = new NotificationService(db, mailer, logger, sender);
    const failuresBefore = await pushFailures(
      'CUSTOMER_APPROVED',
      'permanent_token',
    );

    await service.deliverPush({
      template: 'CUSTOMER_APPROVED',
      userId: USER_ID,
      data: { type: 'CUSTOMER_APPROVED' },
    });

    expect(calls).toHaveLength(2);
    const statuses = [...rows.values()].map((row) => row.status);
    expect(statuses).toEqual(['FAILED', 'SENT']);
    const failed = [...rows.values()].find((row) => row.status === 'FAILED');
    expect(failed?.lastError).toContain('not-registered');
    expect(
      await pushFailures('CUSTOMER_APPROVED', 'permanent_token'),
    ).toBe(failuresBefore + 1);
    expect(deviceUpdates).toEqual([
      { where: { id: DEVICE_A }, data: { pushEnabled: false } },
    ]);
    expect(devices[0]!.pushEnabled).toBe(false);
    expect(devices[1]!.pushEnabled).toBe(true);
    expect(
      logger.lines.some(
        (line) =>
          line.msg === 'notification.push_device_disabled' &&
          (line.obj as { deviceId?: string }).deviceId === DEVICE_A,
      ),
    ).toBe(true);
  });

  it('disables a device when Firebase reports an invalid token by code', async () => {
    const devices: DeviceRow[] = [
      {
        id: DEVICE_A,
        userId: USER_ID,
        token: 'fcm-invalid',
        locale: 'en',
        pushEnabled: true,
      },
    ];
    const { db, rows, deviceUpdates } = makeDb(devices);
    const sender: PushSender = {
      enabled: true,
      send: async () => {
        throw Object.assign(new Error('The registration token is not valid'), {
          code: 'messaging/invalid-registration-token',
        });
      },
    };
    const service = new NotificationService(db, mailer, makeLogger(), sender);

    await service.deliverPush({
      template: 'CUSTOMER_APPROVED',
      userId: USER_ID,
      data: { type: 'CUSTOMER_APPROVED' },
    });

    expect([...rows.values()].map((row) => row.status)).toEqual(['FAILED']);
    expect(deviceUpdates).toEqual([
      { where: { id: DEVICE_A }, data: { pushEnabled: false } },
    ]);
    expect(devices[0]!.pushEnabled).toBe(false);
  });

  it('keeps a device enabled on a transient push failure', async () => {
    const devices: DeviceRow[] = [
      {
        id: DEVICE_A,
        userId: USER_ID,
        token: 'fcm-retryable',
        locale: 'en',
        pushEnabled: true,
      },
    ];
    const { db, rows, deviceUpdates } = makeDb(devices);
    const sender: PushSender = {
      enabled: true,
      send: async () => {
        throw Object.assign(new Error('The service is currently unavailable'), {
          code: 'messaging/server-unavailable',
        });
      },
    };
    const service = new NotificationService(db, mailer, makeLogger(), sender);
    const failuresBefore = await pushFailures(
      'CUSTOMER_APPROVED',
      'provider_error',
    );

    await service.deliverPush({
      template: 'CUSTOMER_APPROVED',
      userId: USER_ID,
      data: { type: 'CUSTOMER_APPROVED' },
    });

    expect([...rows.values()].map((row) => row.status)).toEqual(['FAILED']);
    expect(await pushFailures('CUSTOMER_APPROVED', 'provider_error')).toBe(
      failuresBefore + 1,
    );
    expect(deviceUpdates).toEqual([]);
    expect(devices[0]!.pushEnabled).toBe(true);
  });

  it('still completes delivery when disabling the dead device fails', async () => {
    const devices: DeviceRow[] = [
      {
        id: DEVICE_A,
        userId: USER_ID,
        token: 'fcm-bad',
        locale: 'en',
        pushEnabled: true,
      },
      {
        id: DEVICE_B,
        userId: USER_ID,
        token: 'fcm-good',
        locale: 'en',
        pushEnabled: true,
      },
    ];
    const { db, rows } = makeDb(devices);
    (db.device as unknown as { updateMany: () => Promise<never> }).updateMany =
      async () => {
        throw new Error('registry unavailable');
      };
    const sender: PushSender = {
      enabled: true,
      send: async (message) => {
        if (message.token === 'fcm-bad') {
          throw new Error('messaging/registration-token-not-registered');
        }
        return { providerMessageId: 'fcm-ok' };
      },
    };
    const logger = makeLogger();
    const service = new NotificationService(db, mailer, logger, sender);

    await expect(
      service.deliverPush({
        template: 'CUSTOMER_APPROVED',
        userId: USER_ID,
        data: { type: 'CUSTOMER_APPROVED' },
      }),
    ).resolves.toBeUndefined();

    expect([...rows.values()].map((row) => row.status)).toEqual([
      'FAILED',
      'SENT',
    ]);
    expect(
      logger.lines.some(
        (line) => line.msg === 'notification.push_device_disable_failed',
      ),
    ).toBe(true);
  });

  it('classifies only permanent FCM token errors as dead tokens', () => {
    expect(
      isPermanentPushTokenError(
        Object.assign(new Error('gone'), {
          code: 'messaging/registration-token-not-registered',
        }),
      ),
    ).toBe(true);
    expect(
      isPermanentPushTokenError(
        Object.assign(new Error('bad'), {
          code: 'messaging/invalid-registration-token',
        }),
      ),
    ).toBe(true);
    expect(
      isPermanentPushTokenError(
        new Error('messaging/registration-token-not-registered'),
      ),
    ).toBe(true);
    expect(
      isPermanentPushTokenError(
        Object.assign(new Error('try later'), {
          code: 'messaging/server-unavailable',
        }),
      ),
    ).toBe(false);
    expect(
      isPermanentPushTokenError(
        Object.assign(new Error('misconfigured'), {
          code: 'messaging/authentication-error',
        }),
      ),
    ).toBe(false);
    expect(isPermanentPushTokenError(null)).toBe(false);
    expect(isPermanentPushTokenError('registration-token-not-registered')).toBe(
      false,
    );
  });

  it('skips push entirely when no provider is configured (e-mail still works)', async () => {
    const { db, rows } = makeDb([
      {
        id: DEVICE_A,
        userId: USER_ID,
        token: 'fcm-token-a',
        locale: 'en',
        pushEnabled: true,
      },
    ]);
    const logger = makeLogger();
    const service = new NotificationService(
      db,
      mailer,
      logger,
      new DisabledPushSender(),
    );

    await service.deliverPush({
      template: 'CUSTOMER_APPROVED',
      userId: USER_ID,
      data: { type: 'CUSTOMER_APPROVED' },
    });

    expect(rows.size).toBe(0);
    expect(
      logger.lines.some((line) => line.msg === 'notification.push_disabled'),
    ).toBe(true);
  });

  it('device removal is scoped to its owner (opt-out)', async () => {
    const { db, deletes } = makeDb([]);
    const { DeviceService } = await import('../devices/device.service.js');
    const devices = new DeviceService(db);

    await devices.remove({ userId: USER_ID, deviceId: DEVICE_A });

    expect(deletes).toEqual([
      { where: { id: DEVICE_A, userId: USER_ID } },
    ]);
  });

  it('renders the order, status and invoice templates without customer data', () => {
    expect(renderPush('ORDER_REQUESTED', 'en', {})).toEqual({
      title: 'New order',
      body: 'A new order needs review.',
    });
    expect(
      renderPush('ORDER_STATUS_CHANGED', 'en', { status: 'CONFIRMED' }),
    ).toEqual({
      title: 'Order status updated',
      body: 'Your order status is now CONFIRMED.',
    });
    expect(
      renderPush('ORDER_STATUS_CHANGED', 'ar', { status: 'CANCELLED' }).body,
    ).toContain('CANCELLED');
    expect(renderPush('INVOICE_REJECTED', 'en').title).toBe('Invoice rejected');
    expect(() => renderPush('ORDER_STATUS_CHANGED', 'en', {})).toThrow(
      /requires/,
    );
  });
});
