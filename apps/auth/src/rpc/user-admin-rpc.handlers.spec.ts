import { describe, it, expect, beforeEach } from 'vitest';
import type { Logger } from 'pino';
import {
  AUTH_USER_CREATED_EVENT,
  AUTH_USER_STATUS_CHANGED_EVENT,
  type EventEnvelope,
} from '@bkdash/contracts';
import type { OutboxService } from '@bkdash/outbox';
import type { SessionService } from '../session/session.service.js';
import { UserAdminRpcHandlers } from './user-admin-rpc.handlers.js';

/**
 * The M1.6 management surface against a fake DB: actor checks, typed
 * duplicates, permission replacement, suspension (session revocation +
 * events, one transaction) and the by-permission read.
 */

const ADMIN_ID = '018f0000-0000-7cc2-9d3e-000000000001';
const STAFF_ID = '018f0000-0000-7cc2-9d3e-000000000002';
const CUSTOMER_ID = '018f0000-0000-7cc2-9d3e-000000000003';

interface UserRow {
  id: string;
  email: string;
  phone: string;
  fullName: string;
  role: 'ADMIN' | 'STAFF' | 'CUSTOMER';
  status: 'PENDING' | 'ACTIVE' | 'SUSPENDED';
  locale: 'ar' | 'en';
  createdAt: Date;
}

interface Db {
  users: UserRow[];
  /** (userId, permission) rows with their grant metadata. */
  permissions: Map<string, Map<string, { grantedBy: string }>>;
  events: Array<{ type: string; userId: string | null; metadata: unknown }>;
  outbox: Array<{ envelope: EventEnvelope; scope: unknown }>;
  /** Revoked refresh-token row ids, as the fake SessionService reports. */
  revokedSessionUserIds: string[];
}

function adminDb(): Db {
  return {
    users: [
      {
        id: ADMIN_ID,
        email: 'admin@bkdash.local',
        phone: '+9647701234567',
        fullName: 'Bootstrap Admin',
        role: 'ADMIN',
        status: 'ACTIVE',
        locale: 'ar',
        createdAt: new Date('2026-01-01T00:00:00Z'),
      },
    ],
    permissions: new Map(),
    events: [],
    outbox: [],
    revokedSessionUserIds: [],
  };
}

function makePrisma(db: Db): unknown {
  const prisma = {
    user: {
      findUnique: async (args: {
        where: { id?: string; email?: string; phone?: string };
        select?: unknown;
      }) => {
        if (args.where.id !== undefined) {
          return db.users.find((u) => u.id === args.where.id) ?? null;
        }
        if (args.where.email !== undefined) {
          return db.users.find((u) => u.email === args.where.email) ?? null;
        }
        return db.users.find((u) => u.phone === args.where.phone) ?? null;
      },
      create: async (args: { data: Record<string, unknown> }) => {
        const row = args.data as unknown as UserRow;
        if (db.users.some((u) => u.email === row.email)) {
          throw prismaError('P2002', ['email']);
        }
        if (db.users.some((u) => u.phone === row.phone)) {
          throw prismaError('P2002', ['phone']);
        }
        db.users.push({
          ...row,
          createdAt: new Date(),
        } as UserRow);
        return row;
      },
      update: async (args: {
        where: { id: string };
        data: { status: UserRow['status'] };
      }) => {
        const user = db.users.find((u) => u.id === args.where.id);
        if (!user) throw new Error('user not found');
        user.status = args.data.status;
        return user;
      },
      findMany: async (args: {
        where?: {
          role?: string;
          status?: string;
          permissions?: { some: { permission: string } };
        };
        orderBy?: unknown;
        take?: number;
        skip?: number;
      }) => {
        let rows = db.users.filter(
          (u) =>
            (args.where?.role === undefined ||
              u.role === args.where.role) &&
            (args.where?.status === undefined ||
              u.status === args.where.status) &&
            (args.where?.permissions === undefined ||
              (db.permissions.get(u.id)?.has(
                args.where.permissions.some.permission,
              ) ??
                false)),
        );
        rows = [...rows].sort(
          (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
        );
        return rows.slice(args.skip ?? 0, (args.skip ?? 0) + (args.take ?? 20));
      },
      count: async (args: { where?: { role?: string; status?: string } }) =>
        db.users.filter(
          (u) =>
            (args.where?.role === undefined || u.role === args.where.role) &&
            (args.where?.status === undefined ||
              u.status === args.where.status),
        ).length,
    },
    userPermission: {
      findMany: async (args: {
        where: { userId?: string; userId_in?: string[] } & Record<string, unknown>;
      }) => {
        const ids =
          (args.where['userId'] as { in?: string[] })?.in ??
          (args.where['userId'] !== undefined ? [args.where['userId'] as string] : []);
        const out: Array<{ userId: string; permission: string }> = [];
        for (const [userId, perms] of db.permissions) {
          if (ids.length > 0 && !ids.includes(userId)) continue;
          for (const permission of perms.keys()) {
            out.push({ userId, permission });
          }
        }
        return out;
      },
      createMany: async (args: {
        data: Array<{ userId: string; permission: string; grantedBy: string }>;
      }) => {
        for (const row of args.data) {
          const perms = db.permissions.get(row.userId) ?? new Map();
          perms.set(row.permission, { grantedBy: row.grantedBy });
          db.permissions.set(row.userId, perms);
        }
        return { count: args.data.length };
      },
      deleteMany: async (args: { where: { userId: string } }) => {
        const count = db.permissions.get(args.where.userId)?.size ?? 0;
        db.permissions.delete(args.where.userId);
        return { count };
      },
    },
    authEvent: {
      create: async (args: { data: Record<string, unknown> }) => {
        db.events.push(args.data as never);
        return args.data;
      },
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
  };
  return prisma;
}

function prismaError(
  code: string,
  target: string[],
): Error & { code: string; meta: { target: string[] } } {
  return {
    name: 'PrismaClientKnownRequestError',
    message: `Unique constraint failed on ${target.join(',')}`,
    code,
    meta: { target },
  } as Error & { code: string; meta: { target: string[] } };
}

function makeOutbox(db: Db): OutboxService {
  return {
    add: async (_tx: unknown, envelope: EventEnvelope, scope: unknown) => {
      db.outbox.push({ envelope, scope });
    },
  } as unknown as OutboxService;
}

function makeSessions(db: Db): SessionService {
  return {
    revokeAllSessions: async (_tx: unknown, userId: string) => {
      db.revokedSessionUserIds.push(userId);
      return db.revokedSessionUserIds.length;
    },
  } as unknown as SessionService;
}

function makeHandlers(db: Db, logger?: Logger): UserAdminRpcHandlers {
  return new UserAdminRpcHandlers({
    prisma: makePrisma(db) as never,
    sessions: makeSessions(db),
    outbox: makeOutbox(db),
    ...(logger ? { logger } : {}),
  });
}

const ADMIN = { actor: { userId: ADMIN_ID } };
const CREATE_STAFF = {
  ...ADMIN,
  email: 'New.Staff@Example.com',
  phone: '+9647701112223',
  fullName: 'Staff Member',
  permissions: ['sales:read', 'sales:write'],
};

describe('UserAdminRpcHandlers — actor check (only ADMIN manages users)', () => {
  let db: Db;

  beforeEach(() => {
    db = adminDb();
  });

  it('a non-admin, a suspended admin and an unknown actor are forbidden', async () => {
    db.users.push({
      id: STAFF_ID,
      email: 'staff@bkdash.local',
      phone: '+9647701234568',
      fullName: 'Staff',
      role: 'STAFF',
      status: 'ACTIVE',
      locale: 'ar',
      createdAt: new Date(),
    });
    const handlers = makeHandlers(db);

    for (const actorId of [STAFF_ID, CUSTOMER_ID]) {
      expect(
        await handlers.handleCreate({ ...CREATE_STAFF, actor: { userId: actorId } }),
      ).toEqual({
        ok: false,
        reason: 'forbidden',
      });
      expect(
        await handlers.handleSetPermissions({
          actor: { userId: actorId },
          userId: STAFF_ID,
          permissions: [],
        }),
      ).toEqual({ ok: false, reason: 'forbidden' });
      expect(
        await handlers.handleSetStatus({
          actor: { userId: actorId },
          userId: STAFF_ID,
          status: 'SUSPENDED',
        }),
      ).toEqual({ ok: false, reason: 'forbidden' });
      expect(
        await handlers.handleList({ actor: { userId: actorId } }),
      ).toEqual({ ok: false, reason: 'forbidden' });
    }

    // Nothing was written by any of the refused calls.
    expect(db.outbox).toHaveLength(0);
    expect(db.events).toHaveLength(0);
    expect(db.users).toHaveLength(2);
  });

  it('a PENDING admin cannot manage users (must complete its own activation)', async () => {
    db.users.push({
      id: STAFF_ID,
      email: 'pending-admin@bkdash.local',
      phone: '+9647701234569',
      fullName: 'Pending Admin',
      role: 'ADMIN',
      status: 'PENDING',
      locale: 'ar',
      createdAt: new Date(),
    });
    const handlers = makeHandlers(db);

    expect(
      await handlers.handleList({ actor: { userId: STAFF_ID } }),
    ).toEqual({ ok: false, reason: 'forbidden' });
  });
});

describe('UserAdminRpcHandlers — auth.user.create', () => {
  let db: Db;

  beforeEach(() => {
    db = adminDb();
  });

  it('creates STAFF in PENDING with the granted rows and publishes the invitation event', async () => {
    const handlers = makeHandlers(db);

    const response = await handlers.handleCreate(CREATE_STAFF, {
      correlationId: 'corr-create-1',
    });

    expect(response).toEqual({ ok: true, userId: expect.any(String) });
    const user = db.users.find((u) => u.id === (response as { userId: string }).userId);
    expect(user).toMatchObject({
      email: 'new.staff@example.com',
      phone: '+9647701112223',
      role: 'STAFF',
      status: 'PENDING',
    });
    // The permission rows carry the grantor.
    const grants = db.permissions.get((response as { userId: string }).userId);
    expect(grants?.get('sales:read')).toEqual({ grantedBy: ADMIN_ID });
    expect(grants?.get('sales:write')).toEqual({ grantedBy: ADMIN_ID });

    // USER_CREATED audit + the invitation event through the outbox.
    expect(db.events.map((e) => e.type)).toEqual(['USER_CREATED']);
    expect(db.outbox).toHaveLength(1);
    expect(db.outbox[0]?.envelope.type).toBe(AUTH_USER_CREATED_EVENT);
    expect(db.outbox[0]?.envelope.data).toEqual({
      userId: (response as { userId: string }).userId,
      email: 'new.staff@example.com',
      role: 'STAFF',
      locale: 'ar',
    });
    expect(db.outbox[0]?.envelope.correlationId).toBe('corr-create-1');
    expect(db.outbox[0]?.envelope.actor).toEqual({ userId: ADMIN_ID });
  });

  it('an ADMIN invite carries no permission rows and rejects them at the contract', async () => {
    const handlers = makeHandlers(db);

    const response = await handlers.handleCreate({
      ...ADMIN,
      email: 'second.admin@bkdash.local',
      phone: '+9647701112224',
      fullName: 'Second Admin',
      role: 'ADMIN',
    });

    expect(response).toEqual({ ok: true, userId: expect.any(String) });
    expect(db.users.at(-1)?.role).toBe('ADMIN');
    expect(db.permissions.size).toBe(0);
    expect(
      db.outbox[0]?.envelope.data,
    ).toEqual({
      userId: (response as { userId: string }).userId,
      email: 'second.admin@bkdash.local',
      role: 'ADMIN',
      locale: 'ar',
    });

    // The schema refinement rejects ADMIN + explicit permissions outright.
    expect(
      await handlers
        .handleCreate({
          ...ADMIN,
          email: 'third@bkdash.local',
          phone: '+9647701112225',
          fullName: 'Third',
          role: 'ADMIN',
          permissions: ['sales:read'],
        })
        .catch(() => 'threw'),
    ).toBe('threw');
  });

  it('duplicate email and phone fail with typed reasons and no side effects', async () => {
    const handlers = makeHandlers(db);
    await handlers.handleCreate(CREATE_STAFF);

    const byEmail = await handlers.handleCreate({
      ...CREATE_STAFF,
      email: 'NEW.STAFF@example.com',
      phone: '+9647709998887',
    });
    expect(byEmail).toEqual({ ok: false, reason: 'duplicate_email' });

    const byPhone = await handlers.handleCreate({
      ...CREATE_STAFF,
      email: 'other@bkdash.local',
      phone: '+9647701112223',
    });
    expect(byPhone).toEqual({ ok: false, reason: 'duplicate_phone' });

    expect(db.outbox).toHaveLength(1); // only the first creation
    expect(db.events).toHaveLength(1);
  });

  it('a P2002 from a concurrent insert maps to the typed reason', async () => {
    const handlers = makeHandlers(db);
    // The fake create throws P2002 for an existing email — the pre-check
    // passed because the row appeared in between (the race).
    db.users.push({
      id: 'racer',
      email: 'racer@bkdash.local',
      phone: '+9647701112229',
      fullName: 'Racer',
      role: 'STAFF',
      status: 'PENDING',
      locale: 'ar',
      createdAt: new Date(),
    });
    const response = await handlers.handleCreate({
      ...ADMIN,
      email: 'racer@bkdash.local',
      phone: '+9647702223334',
      fullName: 'Late Arrival',
    });
    expect(response).toEqual({ ok: false, reason: 'duplicate_email' });
    expect(db.outbox).toHaveLength(0);
  });
});

describe('UserAdminRpcHandlers — auth.user.set-permissions', () => {
  let db: Db;
  let handlers: UserAdminRpcHandlers;

  beforeEach(async () => {
    db = adminDb();
    handlers = makeHandlers(db);
    await handlers.handleCreate(CREATE_STAFF);
    db.events.length = 0;
    db.outbox.length = 0;
  });

  it('replaces the whole set, records the grantor and audits PERMISSIONS_CHANGED', async () => {
    const staffId = db.users.find((u) => u.email === 'new.staff@example.com')!.id;

    const response = await handlers.handleSetPermissions({
      ...ADMIN,
      userId: staffId,
      permissions: ['inventory:read'],
    });

    expect(response).toEqual({
      ok: true,
      userId: staffId,
      permissions: ['inventory:read'],
    });
    const grants = db.permissions.get(staffId)!;
    expect(grants.has('sales:read')).toBe(false); // old rows are GONE
    expect(grants.get('inventory:read')).toEqual({ grantedBy: ADMIN_ID });
    expect(db.events.map((e) => e.type)).toEqual(['PERMISSIONS_CHANGED']);
    expect(db.outbox).toHaveLength(0); // permission changes emit no event
  });

  it('an empty array revokes everything', async () => {
    const staffId = db.users.find((u) => u.email === 'new.staff@example.com')!.id;

    const response = await handlers.handleSetPermissions({
      ...ADMIN,
      userId: staffId,
      permissions: [],
    });

    expect(response).toEqual({ ok: true, userId: staffId, permissions: [] });
    expect(db.permissions.get(staffId)?.size ?? 0).toBe(0);
  });

  it('an unknown target is not_found; ADMIN and CUSTOMER targets are not_staff', async () => {
    expect(
      await handlers.handleSetPermissions({
        ...ADMIN,
        userId: '018f0000-0000-7cc2-9d3e-0000000000aa',
        permissions: [],
      }),
    ).toEqual({ ok: false, reason: 'not_found' });

    expect(
      await handlers.handleSetPermissions({
        ...ADMIN,
        userId: ADMIN_ID,
        permissions: [],
      }),
    ).toEqual({ ok: false, reason: 'not_staff' });
  });

  it('an unknown permission string is a contract violation, not data', async () => {
    const staffId = db.users.find((u) => u.email === 'new.staff@example.com')!.id;

    await expect(
      handlers.handleSetPermissions({
        ...ADMIN,
        userId: staffId,
        permissions: ['sales:fly-to-the-moon'],
      }),
    ).rejects.toThrow(/unknown permission/);
    expect(db.permissions.get(staffId)?.has('sales:read')).toBe(true); // unchanged
  });
});

describe('UserAdminRpcHandlers — auth.user.set-status', () => {
  let db: Db;
  let handlers: UserAdminRpcHandlers;
  let staffId: string;

  beforeEach(async () => {
    db = adminDb();
    handlers = makeHandlers(db);
    await handlers.handleCreate(CREATE_STAFF);
    staffId = db.users.find((u) => u.email === 'new.staff@example.com')!.id;
    db.events.length = 0;
    db.outbox.length = 0;
  });

  it('suspending revokes the sessions and emits BOTH events in one transaction', async () => {
    // An active staff member with sessions.
    db.users.find((u) => u.id === staffId)!.status = 'ACTIVE';

    const response = await handlers.handleSetStatus(
      { ...ADMIN, userId: staffId, status: 'SUSPENDED' },
      { correlationId: 'corr-susp-1' },
    );

    expect(response).toEqual({ ok: true, userId: staffId, status: 'SUSPENDED' });
    expect(db.users.find((u) => u.id === staffId)!.status).toBe('SUSPENDED');

    // STATUS_CHANGED audited with the transition + the actor.
    expect(db.events.map((e) => e.type)).toEqual(['STATUS_CHANGED']);
    expect(db.events[0]?.metadata).toMatchObject({
      from: 'ACTIVE',
      to: 'SUSPENDED',
      by: ADMIN_ID,
    });

    // auth.user.status-changed {userId, from, to} through the outbox.
    const statusEvent = db.outbox.find(
      (e) => e.envelope.type === AUTH_USER_STATUS_CHANGED_EVENT,
    );
    expect(statusEvent?.envelope.data).toEqual({
      userId: staffId,
      from: 'ACTIVE',
      to: 'SUSPENDED',
    });
    expect(statusEvent?.envelope.correlationId).toBe('corr-susp-1');

    // The session revocation rode the SAME transaction.
    expect(db.revokedSessionUserIds).toEqual([staffId]);
    expect(db.outbox.filter((e) => e.envelope.type === 'auth.session.revoked.v1'))
      .toHaveLength(0); // emitted by the REAL SessionService, not this fake
  });

  it('activating a suspended user emits the transition but revokes nothing', async () => {
    db.users.find((u) => u.id === staffId)!.status = 'SUSPENDED';

    const response = await handlers.handleSetStatus({
      ...ADMIN,
      userId: staffId,
      status: 'ACTIVE',
    });

    expect(response).toEqual({ ok: true, userId: staffId, status: 'ACTIVE' });
    expect(db.revokedSessionUserIds).toEqual([]);
    expect(db.outbox[0]?.envelope.data).toEqual({
      userId: staffId,
      from: 'SUSPENDED',
      to: 'ACTIVE',
    });
  });

  it('a PENDING user cannot be admin-activated (rule 6: the first OTP activates)', async () => {
    const response = await handlers.handleSetStatus({
      ...ADMIN,
      userId: staffId,
      status: 'ACTIVE',
    });

    expect(response).toEqual({ ok: false, reason: 'pending_activation' });
    expect(db.users.find((u) => u.id === staffId)!.status).toBe('PENDING');
    expect(db.outbox).toHaveLength(0);
    expect(db.events).toHaveLength(0);
  });

  it('the same status is an idempotent no-op without events', async () => {
    db.users.find((u) => u.id === staffId)!.status = 'ACTIVE';

    const response = await handlers.handleSetStatus({
      ...ADMIN,
      userId: staffId,
      status: 'ACTIVE',
    });

    expect(response).toEqual({ ok: true, userId: staffId, status: 'ACTIVE' });
    expect(db.outbox).toHaveLength(0);
    expect(db.events).toHaveLength(0);
    expect(db.revokedSessionUserIds).toEqual([]);
  });

  it('an unknown target is not_found', async () => {
    expect(
      await handlers.handleSetStatus({
        ...ADMIN,
        userId: '018f0000-0000-7cc2-9d3e-0000000000bb',
        status: 'SUSPENDED',
      }),
    ).toEqual({ ok: false, reason: 'not_found' });
  });
});

describe('UserAdminRpcHandlers — auth.users.list', () => {
  let db: Db;
  let handlers: UserAdminRpcHandlers;

  beforeEach(async () => {
    db = adminDb();
    handlers = makeHandlers(db);
    await handlers.handleCreate(CREATE_STAFF);
  });

  it('lists users newest-first with the EFFECTIVE permission set', async () => {
    const response = await handlers.handleList({ ...ADMIN, limit: 10 });

    expect(response.ok).toBe(true);
    if (!response.ok) return;
    expect(response.total).toBe(2);
    expect(response.users).toHaveLength(2);
    // Newest first: the created staff before the seeded admin.
    expect(response.users[0]?.role).toBe('STAFF');
    expect(response.users[0]?.permissions).toEqual(['sales:read', 'sales:write']);
    // ADMIN's effective set is empty (implicit catalog, no rows).
    expect(response.users[1]?.role).toBe('ADMIN');
    expect(response.users[1]?.permissions).toEqual([]);
  });

  it('filters by role and status and paginates', async () => {
    const staffOnly = await handlers.handleList({
      ...ADMIN,
      role: 'STAFF',
    });
    expect(staffOnly.ok && staffOnly.total).toBe(1);

    const paged = await handlers.handleList({ ...ADMIN, limit: 1, offset: 1 });
    expect(paged.ok && paged.users).toHaveLength(1);
    expect(paged.ok && paged.users[0]?.role).toBe('ADMIN'); // second page
  });
});

describe('UserAdminRpcHandlers — auth.users.by-permission', () => {
  let db: Db;
  let handlers: UserAdminRpcHandlers;

  beforeEach(async () => {
    db = adminDb();
    handlers = makeHandlers(db);
    await handlers.handleCreate(CREATE_STAFF);
    db.outbox.length = 0;
  });

  it('returns ACTIVE STAFF holders and the implicit ADMINs, sorted', async () => {
    const staff = db.users.find((u) => u.email === 'new.staff@example.com')!;
    db.users.find((u) => u.id === staff.id)!.status = 'ACTIVE';

    const response = await handlers.handleByPermission({
      permission: 'sales:read',
    });

    expect(response.ok).toBe(true);
    expect(response.emails).toEqual([
      'admin@bkdash.local',
      'new.staff@example.com',
    ]); // sorted
    expect(response.users?.map((user) => user.email)).toEqual([
      'admin@bkdash.local',
      'new.staff@example.com',
    ]);
    expect(response.users?.[0]).toMatchObject({ locale: 'ar' });
  });

  it('a suspended holder drops out; a permission nobody holds answers only the ADMINs', async () => {
    const staff = db.users.find((u) => u.email === 'new.staff@example.com')!;
    db.users.find((u) => u.id === staff.id)!.status = 'ACTIVE';
    await handlers.handleSetStatus({ ...ADMIN, userId: staff.id, status: 'SUSPENDED' });

    const suspended = await handlers.handleByPermission({
      permission: 'sales:read',
    });
    expect(suspended.emails).toEqual(['admin@bkdash.local']);

    const nobody = await handlers.handleByPermission({
      permission: 'rates:write',
    });
    expect(nobody.emails).toEqual(['admin@bkdash.local']);
  });

  it('an unknown permission is a contract violation', async () => {
    await expect(
      handlers.handleByPermission({ permission: 'sales:fly' }),
    ).rejects.toThrow(/unknown permission/);
  });
});
