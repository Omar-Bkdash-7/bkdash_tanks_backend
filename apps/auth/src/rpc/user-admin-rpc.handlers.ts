import {
  AUTH_USER_CREATED_EVENT,
  AUTH_USER_STATUS_CHANGED_EVENT,
  makeEventEnvelope,
  newEventId,
  parseUserCreateMessage,
  parseUserSetPermissionsMessage,
  parseUserSetStatusMessage,
  parseUsersByPermissionMessage,
  parseUsersByRoleMessage,
  parseUsersListMessage,
  type AuthUserCreateResponse,
  type AuthUserSetPermissionsResponse,
  type AuthUserSetStatusResponse,
  type AuthUsersByPermissionResponse,
  type AuthUsersByRoleResponse,
  type AuthUsersListResponse,
} from '@bkdash/contracts';
import { isPermission, type Permission } from '@bkdash/common';
import { OutboxService } from '@bkdash/outbox';
import type { RpcHandlerContext } from '@bkdash/messaging';
import type { Logger } from 'pino';
import { normalizeEmail, normalizePhone } from '../contact/normalize.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { SessionService } from '../session/session.service.js';

/** Structural surface the management handlers need (tx or client). */
type DbClient = Pick<
  Prisma.TransactionClient,
  'user' | 'userPermission' | 'authEvent'
> & {
  $transaction<R>(
    fn: (tx: Prisma.TransactionClient) => Promise<R>,
    options?: { maxWait?: number; timeout?: number },
  ): Promise<R>;
};

export interface UserAdminRpcHandlersOptions {
  prisma: DbClient;
  sessions: SessionService;
  outbox: OutboxService;
  logger?: Logger;
}

/**
 * The ADMIN management surface behind `auth.user.create`,
 * `auth.user.set-permissions`, `auth.user.set-status`, `auth.users.list`
 * and `auth.users.by-permission` (docs/tasks/m1.md M1.6;
 * docs/design/04-auth.md `user_permissions` + `auth_events`).
 *
 * "Only ADMIN manages users" is enforced HERE, not only at the gateway
 * (M1.7): every management message carries `actor: {userId}` and auth
 * re-verifies the actor from its OWN database — role ADMIN and status
 * ACTIVE — on every call. The broker is not a trust boundary; a client
 * that claims an admin id without being one gets `forbidden`.
 *
 * Status changes follow rule 6: PENDING is activated by the FIRST
 * successful OTP only, so an admin cannot force-activate a pending
 * account (`pending_activation`). Suspending revokes every live session
 * of the user and emits `auth.session.revoked {userId}` — atomically with
 * the status change and the `auth.user.status-changed` event, all in ONE
 * transaction through the outbox.
 */
export class UserAdminRpcHandlers {
  private readonly prisma: DbClient;
  private readonly sessions: SessionService;
  private readonly outbox: OutboxService;
  private readonly logger?: Logger;

  constructor(options: UserAdminRpcHandlersOptions) {
    this.prisma = options.prisma;
    this.sessions = options.sessions;
    this.outbox = options.outbox;
    this.logger = options.logger;
  }

  async handleCreate(
    raw: unknown,
    ctx: RpcHandlerContext = {},
  ): Promise<AuthUserCreateResponse> {
    const message = parseUserCreateMessage(raw);
    if ((await this.adminCheck(message.actor.userId)) !== 'ok') {
      return { ok: false, reason: 'forbidden' };
    }

    const email = normalizeEmail(message.email);
    const phone = normalizePhone(message.phone);

    // Typed duplicates (the same vocabulary as self-registration); the
    // unique constraints back the pre-check up (P2002 → the same reasons).
    const byEmail = await this.prisma.user.findUnique({
      where: { email },
      select: { id: true },
    });
    if (byEmail !== null) {
      return this.dup('duplicate_email');
    }
    const byPhone = await this.prisma.user.findUnique({
      where: { phone },
      select: { id: true },
    });
    if (byPhone !== null) {
      return this.dup('duplicate_phone');
    }

    const userId = newEventId();
    const now = new Date();
    try {
      // ONE transaction: the user row, the permission grants (STAFF), the
      // USER_CREATED audit row and the outbox event for the invitation
      // email — atomic or nothing (the 13-flows.md rule).
      await this.prisma.$transaction(async (tx) => {
        await tx.user.create({
          data: {
            id: userId,
            email,
            phone,
            fullName: message.fullName,
            role: message.role,
            status: 'PENDING',
            ...(message.locale ? { locale: message.locale } : {}),
          },
        });
        if (message.role === 'STAFF' && message.permissions?.length) {
          const permissions = distinctCatalogPermissions(message.permissions);
          await tx.userPermission.createMany({
            data: permissions.map((permission) => ({
              userId,
              permission,
              grantedBy: message.actor.userId,
            })),
          });
        }
        await tx.authEvent.create({
          data: {
            userId,
            email,
            type: 'USER_CREATED',
            ip: message.ip ?? null,
            userAgent: message.userAgent ?? null,
            metadata: {
              role: message.role,
              ...(message.permissions?.length
                ? { permissions: message.permissions }
                : {}),
            },
          },
        });
        await this.outbox.add(
          tx,
          makeEventEnvelope({
            type: AUTH_USER_CREATED_EVENT,
            version: 1,
            producer: 'auth',
            occurredAt: now.toISOString(),
            correlationId: ctx.correlationId ?? newEventId(),
            actor: { userId: message.actor.userId },
            // The catalog row: userId, email, role, locale — the
            // invitation email's needs, nothing more.
            data: {
              userId,
              email,
              role: message.role,
              locale: message.locale ?? 'ar',
            },
          }),
          { aggregateType: 'User', aggregateId: userId },
        );
      });
    } catch (error) {
      const reason = uniqueViolationReason(error);
      if (reason !== null) {
        return this.dup(reason);
      }
      throw error;
    }

    this.logger?.info(
      {
        rpc: 'auth.user.create',
        outcome: 'created',
        role: message.role,
        permissionCount: message.permissions?.length ?? 0,
      },
      'auth.user.created',
    );
    return { ok: true, userId };
  }

  async handleSetPermissions(
    raw: unknown,
    _ctx: RpcHandlerContext = {},
  ): Promise<AuthUserSetPermissionsResponse> {
    const message = parseUserSetPermissionsMessage(raw);
    if ((await this.adminCheck(message.actor.userId)) !== 'ok') {
      return { ok: false, reason: 'forbidden' };
    }
    // Catalog membership: a stale client catalog is a client bug, not data.
    for (const permission of message.permissions) {
      if (!isPermission(permission)) {
        throw new Error(`unknown permission "${permission}" — not in the catalog`);
      }
    }

    const target = await this.prisma.user.findUnique({
      where: { id: message.userId },
      select: { id: true, role: true },
    });
    if (target === null) {
      return { ok: false, reason: 'not_found' };
    }
    if (target.role !== 'STAFF') {
      // ADMIN holds the catalog implicitly, CUSTOMER none — neither takes
      // rows, and rewriting one implicitly is a design violation.
      return { ok: false, reason: 'not_staff' };
    }

    const permissions = distinctCatalogPermissions(message.permissions);
    // FULL replacement in ONE transaction: delete the old rows, insert the
    // new ones (grantedBy = the acting ADMIN), audit PERMISSIONS_CHANGED.
    // No event — the fresh access token re-resolves permissions at the
    // next refresh (M1.5), which is the propagation mechanism.
    await this.prisma.$transaction(async (tx) => {
      await tx.userPermission.deleteMany({ where: { userId: target.id } });
      if (permissions.length > 0) {
        await tx.userPermission.createMany({
          data: permissions.map((permission) => ({
            userId: target.id,
            permission,
            grantedBy: message.actor.userId,
          })),
        });
      }
      await tx.authEvent.create({
        data: {
          userId: target.id,
          email: null,
          type: 'PERMISSIONS_CHANGED',
          ip: message.ip ?? null,
          userAgent: message.userAgent ?? null,
          metadata: {
            permissions,
            by: message.actor.userId,
          } as Prisma.InputJsonValue,
        },
      });
    });

    this.logger?.info(
      {
        rpc: 'auth.user.set-permissions',
        outcome: 'applied',
        count: permissions.length,
      },
      'auth.user.permissions_changed',
    );
    return { ok: true, userId: target.id, permissions };
  }

  async handleSetStatus(
    raw: unknown,
    ctx: RpcHandlerContext = {},
  ): Promise<AuthUserSetStatusResponse> {
    const message = parseUserSetStatusMessage(raw);
    if ((await this.adminCheck(message.actor.userId)) !== 'ok') {
      return { ok: false, reason: 'forbidden' };
    }

    const target = await this.prisma.user.findUnique({
      where: { id: message.userId },
      select: { id: true, status: true },
    });
    if (target === null) {
      return { ok: false, reason: 'not_found' };
    }

    // Idempotent: the end state already held — nothing changes, no audit,
    // no events.
    if (target.status === message.status) {
      this.logger?.debug(
        { rpc: 'auth.user.set-status', outcome: 'noop' },
        'auth.user.status_changed',
      );
      return { ok: true, userId: target.id, status: message.status };
    }

    // Rule 6: PENDING is activated by the FIRST successful OTP — an admin
    // cannot skip the email proof.
    if (message.status === 'ACTIVE' && target.status === 'PENDING') {
      return { ok: false, reason: 'pending_activation' };
    }

    const from = target.status;
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: target.id },
        data: { status: message.status },
      });
      await tx.authEvent.create({
        data: {
          userId: target.id,
          email: null,
          type: 'STATUS_CHANGED',
          ip: message.ip ?? null,
          userAgent: message.userAgent ?? null,
          metadata: {
            from,
            to: message.status,
            by: message.actor.userId,
          } as Prisma.InputJsonValue,
        },
      });
      // The catalog events ride the SAME transaction: the status change,
      // its event and (on suspension) the session revocation commit
      // together or not at all.
      await this.outbox.add(
        tx,
        makeEventEnvelope({
          type: AUTH_USER_STATUS_CHANGED_EVENT,
          version: 1,
          producer: 'auth',
          occurredAt: now.toISOString(),
          correlationId: ctx.correlationId ?? newEventId(),
          actor: { userId: message.actor.userId },
          data: { userId: target.id, from, to: message.status },
        }),
        { aggregateType: 'User', aggregateId: target.id },
      );
      if (message.status === 'SUSPENDED') {
        await this.sessions.revokeAllSessions(tx, target.id, {
          ip: message.ip,
          userAgent: message.userAgent,
          correlationId: ctx.correlationId,
          actorId: message.actor.userId,
        });
      }
    });

    this.logger?.info(
      {
        rpc: 'auth.user.set-status',
        outcome: 'changed',
        from,
        to: message.status,
      },
      'auth.user.status_changed',
    );
    return { ok: true, userId: target.id, status: message.status };
  }

  async handleList(
    raw: unknown,
    _ctx: RpcHandlerContext = {},
  ): Promise<AuthUsersListResponse> {
    const message = parseUsersListMessage(raw);
    if ((await this.adminCheck(message.actor.userId)) !== 'ok') {
      return { ok: false, reason: 'forbidden' };
    }

    const where = {
      ...(message.role ? { role: message.role } : {}),
      ...(message.status ? { status: message.status } : {}),
    };
    const users = await this.prisma.user.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: message.limit,
      skip: message.offset,
      select: {
        id: true,
        email: true,
        phone: true,
        fullName: true,
        role: true,
        status: true,
        locale: true,
      },
    });
    const total = await this.prisma.user.count({ where });

    // The EFFECTIVE permission set: the rows for STAFF, nothing for ADMIN
    // (implicit catalog) and CUSTOMER (none).
    const staffIds = users
      .filter((user) => user.role === 'STAFF')
      .map((user) => user.id);
    const permissionRows =
      staffIds.length > 0
        ? await this.prisma.userPermission.findMany({
            where: { userId: { in: staffIds } },
            select: { userId: true, permission: true },
          })
        : [];
    const permissionsByUser = new Map<string, Permission[]>();
    for (const row of permissionRows) {
      const list = permissionsByUser.get(row.userId) ?? [];
      list.push(row.permission as Permission);
      permissionsByUser.set(row.userId, list);
    }

    return {
      ok: true,
      total,
      limit: message.limit,
      offset: message.offset,
      users: users.map((user) => ({
        ...user,
        permissions: permissionsByUser.get(user.id) ?? [],
      })),
    };
  }

  async handleByPermission(
    raw: unknown,
    _ctx: RpcHandlerContext = {},
  ): Promise<AuthUsersByPermissionResponse> {
    const message = parseUsersByPermissionMessage(raw);
    if (!isPermission(message.permission)) {
      throw new Error(
        `unknown permission "${message.permission}" — not in the catalog`,
      );
    }

    // ACTIVE holders only — suspended and unactivated accounts must not
    // receive alerts. STAFF by explicit row; ADMIN implicitly holds the
    // whole catalog (an alert with no STAFF holder must still reach the
    // ADMINs — that is the operational point of the RPC).
    const [staff, admins] = await Promise.all([
      this.prisma.user.findMany({
        where: {
          role: 'STAFF',
          status: 'ACTIVE',
          permissions: { some: { permission: message.permission } },
        },
        select: { id: true, email: true, locale: true },
      }),
      this.prisma.user.findMany({
        where: { role: 'ADMIN', status: 'ACTIVE' },
        select: { id: true, email: true, locale: true },
      }),
    ]);
    const users = [...staff, ...admins]
      .map((user) => ({
        userId: user.id,
        email: user.email,
        locale: user.locale,
      }))
      .sort((a, b) => a.email.localeCompare(b.email));

    return {
      ok: true,
      permission: message.permission,
      emails: users.map((user) => user.email),
      users,
    };
  }

  async handleByRole(raw: unknown): Promise<AuthUsersByRoleResponse> {
    const message = parseUsersByRoleMessage(raw);
    const users = await this.prisma.user.findMany({
      where: { role: message.role, status: 'ACTIVE' },
      select: { id: true, email: true, locale: true },
      orderBy: { email: 'asc' },
    });
    return {
      ok: true,
      role: message.role,
      users: users.map((user) => ({
        userId: user.id,
        email: user.email,
        locale: user.locale,
      })),
    };
  }

  /** Loads the actor and verifies ADMIN + ACTIVE against auth's own DB. */
  private async adminCheck(
    actorId: string,
  ): Promise<'ok' | 'forbidden'> {
    const actor = await this.prisma.user.findUnique({
      where: { id: actorId },
      select: { role: true, status: true },
    });
    if (actor === null || actor.role !== 'ADMIN' || actor.status !== 'ACTIVE') {
      this.logger?.warn(
        { rpc: 'auth.user.*', outcome: 'forbidden', actorId },
        'auth.user.forbidden',
      );
      return 'forbidden';
    }
    return 'ok';
  }

  private dup(reason: 'duplicate_email' | 'duplicate_phone'): {
    ok: false;
    reason: 'duplicate_email' | 'duplicate_phone';
  } {
    this.logger?.info(
      { rpc: 'auth.user.create', outcome: reason },
      'auth.user.created',
    );
    return { ok: false, reason };
  }
}

/** Maps a Prisma unique-violation (P2002) to the violated field. */
function uniqueViolationReason(
  error: unknown,
): 'duplicate_email' | 'duplicate_phone' | null {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  ) {
    const target = (error as { meta?: { target?: unknown } }).meta?.target;
    const fields = Array.isArray(target)
      ? target.filter((entry): entry is string => typeof entry === 'string')
      : [];
    return fields.includes('email') ? 'duplicate_email' : 'duplicate_phone';
  }
  return null;
}

/** De-duplicates while keeping the caller's order. */
function distinctCatalogPermissions(
  permissions: readonly string[],
): Permission[] {
  return [...new Set(permissions)] as Permission[];
}
