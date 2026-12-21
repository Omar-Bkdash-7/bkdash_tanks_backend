import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as amqp from 'amqplib';
import type { ChannelModel } from 'amqplib';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createLogger, type AppConfig } from '@bkdash/common';
import {
  AUTH_OTP_REQUEST_RPC,
  AUTH_OTP_VERIFY_RPC,
  AUTH_REFRESH_RPC,
  AUTH_USER_CREATE_RPC,
  AUTH_USER_SET_PERMISSIONS_RPC,
  AUTH_USER_SET_STATUS_RPC,
  AUTH_USERS_BY_PERMISSION_RPC,
  AUTH_USERS_LIST_RPC,
  EVENTS_EXCHANGE,
  OTP_SEND_COMMAND,
  parseOtpSendCommand,
  type OtpSendCommand,
} from '@bkdash/contracts';
import {
  EphemeralCommandConsumer,
  RpcClient,
  type EphemeralProcessingErrorContext,
} from '@bkdash/messaging';
import {
  startMailpit,
  startPostgres,
  startRabbitMq,
  startRedis,
  type StartedMailpit,
  type StartedPostgres,
  type StartedRabbitMq,
  type StartedRedis,
} from '@bkdash/testing';
import { jwtVerify } from 'jose';
import { createTransport } from 'nodemailer';

// Relative imports on purpose: the e2e exercises the auth service's OWN
// wiring (the M0.6 pattern of record, ADR-002).
import { AppModule } from '../src/app.module.js';
import { loadAuthRuntimeConfig } from '../src/config/auth.config.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

/**
 * M1.6 verification (docs/tasks/m1.md) against real Postgres, Redis,
 * RabbitMQ and Mailpit:
 *
 *   the seeded ADMIN creates a STAFF account with permissions (PENDING,
 *   `auth.user.created.v1` through the outbox) → the staff logs in over
 *   the real OTP path (PENDING→ACTIVE, token carries the granted
 *   permissions) → only ADMIN manages users (staff/unknown actors are
 *   forbidden) → `auth.users.by-permission` returns exactly the ACTIVE
 *   holders → `auth.user.set-permissions` replaces the set and the NEXT
 *   REFRESH re-resolves it → SUSPENDING revokes the sessions and emits
 *   `auth.user.status-changed` + `auth.session.revoked {userId}` and the
 *   staff's refresh token is INVALID → activate brings the account back.
 */

const ADMIN_EMAIL = 'admin@bkdash.local';
const ADMIN_PHONE = '+9647701234567';
const STAFF_EMAIL = 'new.staff@example.com';
const STAFF_PHONE = '+9647701112223';
const STAFF_NAME = 'New Staff Member';

async function waitFor<T>(
  fn: () => Promise<T | null | undefined>,
  what: string,
  timeoutMs = 15_000,
): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value !== null && value !== undefined) return value;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** Polls until `fn` holds (used for "nothing new arrives" too). */
async function eventually(
  fn: () => Promise<boolean>,
  what: string,
  timeoutMs = 8_000,
): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

interface MailpitSummary {
  ID: string;
  Subject: string;
  To: Array<{ Address: string }>;
}

interface MailpitDetail extends MailpitSummary {
  Text: string;
}

async function mailpitMessages(
  apiUrl: string,
): Promise<{ total: number; messages: MailpitSummary[] }> {
  const response = await fetch(`${apiUrl}/api/v1/messages`);
  return (await response.json()) as { total: number; messages: MailpitSummary[] };
}

async function mailpitDetail(apiUrl: string, id: string): Promise<MailpitDetail> {
  const response = await fetch(`${apiUrl}/api/v1/message/${id}`);
  return (await response.json()) as MailpitDetail;
}

/**
 * The test-side stand-in for the notification service: consumes the
 * ephemeral command and delivers the email through Mailpit via SMTP.
 */
class FakeNotificationConsumer extends EphemeralCommandConsumer<OtpSendCommand> {
  readonly sent: Array<{ command: OtpSendCommand }> = [];
  readonly errors: EphemeralProcessingErrorContext[] = [];

  constructor(
    channel: amqp.Channel,
    queue: string,
    smtp: { host: string; port: number },
  ) {
    super(channel, queue);
    this.transporter = createTransport({
      host: smtp.host,
      port: smtp.port,
      secure: false,
      tls: { rejectUnauthorized: false },
    });
  }

  private transporter: ReturnType<typeof createTransport>;

  protected parse(content: string): OtpSendCommand {
    return parseOtpSendCommand(JSON.parse(content));
  }

  protected async handle(command: OtpSendCommand): Promise<void> {
    await this.transporter.sendMail({
      from: 'no-reply@bkdash.local',
      to: command.toAddress,
      subject: 'bkdash login code',
      text: `Your bkdash login code is: ${command.code}`,
    });
    this.sent.push({ command });
  }

  protected onProcessingError(context: EphemeralProcessingErrorContext): void {
    this.errors.push(context);
  }
}

/** One captured event envelope (the outbox worker's published JSON). */
interface CapturedEvent {
  type: string;
  data: Record<string, unknown>;
  correlationId: string;
  actor: { userId?: string; role?: string };
}

describe('auth user and permission management (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let postgres: StartedPostgres;
  let redis: StartedRedis;
  let rabbit: StartedRabbitMq;
  let mailpit: StartedMailpit;
  let amqpConnection: ChannelModel;
  let rpcChannel: amqp.Channel;
  let rpc: RpcClient;
  let fakeConsumer: FakeNotificationConsumer;
  let fakeChannel: amqp.Channel;
  let fakeConnection: ChannelModel;
  let eventsConnection: ChannelModel;
  let eventsChannel: amqp.Channel;
  /** Every event the capture queue received, in arrival order. */
  const captured: CapturedEvent[] = [];
  /** State carried across the ordered tests of this file. */
  const state: {
    adminId: string;
    staffId: string;
    staffRefreshToken: string;
    staffAccessToken: string;
  } = {
    adminId: '',
    staffId: '',
    staffRefreshToken: '',
    staffAccessToken: '',
  };
  let publicPemGlobal: string;
  const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

  beforeAll(async () => {
    postgres = await startPostgres();
    redis = await startRedis();
    rabbit = await startRabbitMq();
    mailpit = await startMailpit();

    // The repository's own deploy path: migrate the auth schema, then seed
    // the bootstrap ADMIN (the env is passed explicitly — sourcing the repo
    // .env is not shell-safe here).
    const deployed = spawnSync(
      process.execPath,
      ['scripts/prisma-loop.mjs', 'migrate-deploy', 'auth'],
      {
        cwd: repoRoot,
        env: { ...process.env, AUTH_DATABASE_URL: postgres.url },
        encoding: 'utf8',
      },
    );
    if (deployed.status !== 0) {
      throw new Error(
        `prisma migrate deploy failed:\n${deployed.stdout}\n${deployed.stderr}`,
      );
    }
    const seeded = spawnSync(
      process.execPath,
      ['apps/auth/prisma/seed.mjs'],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          DATABASE_URL: postgres.url,
          BOOTSTRAP_ADMIN_EMAIL: ADMIN_EMAIL,
          BOOTSTRAP_ADMIN_PHONE: ADMIN_PHONE,
          BOOTSTRAP_ADMIN_NAME: 'Bootstrap Admin',
        },
        encoding: 'utf8',
      },
    );
    if (seeded.status !== 0) {
      throw new Error(`seed failed:\n${seeded.stdout}\n${seeded.stderr}`);
    }

    // The JWT material (session rule 4): a fresh RSA pair per run.
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    publicPemGlobal = publicPem;

    const auth = loadAuthRuntimeConfig({
      AUTH_OTP_PEPPER: 'e2e-otp-pepper-0123456789abcdef',
      AUTH_OTP_CODE_TTL_SECONDS: '300',
      AUTH_OTP_RESEND_INTERVAL_SECONDS: '60',
      AUTH_OTP_MAX_ATTEMPTS: '5',
      AUTH_OTP_CODE_LENGTH: '6',
      AUTH_JWT_PRIVATE_KEY: privatePem,
      AUTH_JWT_PUBLIC_KEY: publicPem,
      AUTH_JWT_KID: 'e2e-key-1',
      AUTH_JWT_ISSUER: 'bkdash-auth',
      AUTH_RABBITMQ_URL: rabbit.url,
    });

    const config: AppConfig = {
      port: 0,
      logLevel: 'warn',
      baseCurrency: 'SYP',
      secondaryCurrency: 'USD',
      factoryTimezone: 'Asia/Damascus',
      payrollOvertimeCoefficient: 1.5,
      money: { amountDecimals: 2, priceDecimals: 6, quantityDecimals: 3 },
      pagination: { defaultLimit: 50, maxLimit: 200 },
    };

    // The OTP store wiring reads the Redis URL from the environment at
    // module-assembly time (OtpModule.forRoot redisUrl path).
    process.env['AUTH_REDIS_URL'] = redis.url;

    const moduleRef = await Test.createTestingModule({
      imports: [
        AppModule.forRoot({ config, logger: createLogger({ level: 'warn' }), auth, prismaUrl: postgres.url }),
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);
    const admin = await prisma.user.findUnique({
      where: { email: ADMIN_EMAIL },
      select: { id: true },
    });
    state.adminId = admin!.id;

    // The RPC client: direct reply-to over its own connection.
    amqpConnection = await amqp.connect(rabbit.url);
    amqpConnection.on('error', () => undefined);
    rpcChannel = await amqpConnection.createChannel();
    rpcChannel.on('error', () => undefined);
    rpc = new RpcClient(rpcChannel, 10_000);
    await rpc.start();

    // The test-side notification: consumes the command queue and emails
    // Mailpit (the staff login in test 3 reads the code back from there).
    fakeConnection = await amqp.connect(rabbit.url);
    fakeConnection.on('error', () => undefined);
    fakeChannel = await fakeConnection.createChannel();
    fakeChannel.on('error', () => undefined);
    fakeConsumer = new FakeNotificationConsumer(
      fakeChannel,
      OTP_SEND_COMMAND,
      { host: mailpit.host, port: mailpit.smtpPort },
    );
    await fakeConsumer.start();

    // The TEST-SIDE event capture: a queue bound to `bkdash.events` for the
    // three M1.6-relevant event names. The outbox worker publishes
    // asynchronously (≈1 s poll), so assertions poll with `eventually`.
    eventsConnection = await amqp.connect(rabbit.url);
    eventsConnection.on('error', () => undefined);
    eventsChannel = await eventsConnection.createChannel();
    eventsChannel.on('error', () => undefined);
    await eventsChannel.assertExchange(EVENTS_EXCHANGE, 'topic', { durable: true });
    await eventsChannel.assertQueue('test.m16-event-capture', {
      durable: true,
      autoDelete: true,
    });
    for (const pattern of [
      'auth.user.created.v1',
      'auth.user.status-changed.v1',
      'auth.session.revoked.v1',
    ]) {
      await eventsChannel.bindQueue('test.m16-event-capture', EVENTS_EXCHANGE, pattern);
    }
    await eventsChannel.consume('test.m16-event-capture', (message) => {
      if (message === null) return;
      const envelope = JSON.parse(
        message.content.toString('utf8'),
      ) as CapturedEvent;
      captured.push({
        type: envelope.type,
        data: envelope.data,
        correlationId: envelope.correlationId,
        actor: envelope.actor,
      });
      void eventsChannel.ack(message);
    });
  }, 300_000);

  afterAll(async () => {
    await fakeConsumer?.stop().catch(() => undefined);
    await fakeChannel?.close().catch(() => undefined);
    await fakeConnection?.close().catch(() => undefined);
    await eventsChannel?.close().catch(() => undefined);
    await eventsConnection?.close().catch(() => undefined);
    await rpc?.stop().catch(() => undefined);
    await rpcChannel?.close().catch(() => undefined);
    await amqpConnection?.close().catch(() => undefined);
    await app?.close().catch(() => undefined);
    await mailpit?.stop();
    await rabbit?.stop();
    await redis?.stop();
    await postgres?.stop();
  }, 60_000);

  it('the seeded ADMIN creates a STAFF account with permissions and the invitation event is published', async () => {
    const response = await rpc.request<{ ok: boolean; userId?: string }>(
      '',
      AUTH_USER_CREATE_RPC,
      {
        actor: { userId: state.adminId },
        email: STAFF_EMAIL,
        phone: STAFF_PHONE,
        fullName: STAFF_NAME,
        locale: 'en',
        permissions: ['sales:read', 'inventory:read'],
      },
    );

    expect(response).toMatchObject({ ok: true });
    state.staffId = response.userId!;

    // The row of record: STAFF, PENDING (activated by the first OTP).
    const user = await prisma.user.findUnique({
      where: { id: state.staffId },
      select: { email: true, role: true, status: true, locale: true },
    });
    expect(user).toMatchObject({
      email: 'new.staff@example.com',
      role: 'STAFF',
      status: 'PENDING',
      locale: 'en',
    });

    // The permission rows carry the grantor.
    const grants = await prisma.userPermission.findMany({
      where: { userId: state.staffId },
      select: { permission: true, grantedBy: true },
    });
    expect(grants.map((g) => g.permission).sort()).toEqual([
      'inventory:read',
      'sales:read',
    ]);
    for (const grant of grants) {
      expect(grant.grantedBy).toBe(state.adminId);
    }

    // The USER_CREATED audit row.
    expect(
      await prisma.authEvent.count({
        where: { userId: state.staffId, type: 'USER_CREATED' },
      }),
    ).toBe(1);

    // The invitation event arrives through the outbox with exactly the
    // catalog row's data (userId, email, role, locale — no more).
    await eventually(
      async () =>
        captured.some((e) => e.type === 'auth.user.created.v1'),
      'the auth.user.created event',
    );
    const event = captured.find((e) => e.type === 'auth.user.created.v1')!;
    expect(event.data).toEqual({
      userId: state.staffId,
      email: 'new.staff@example.com',
      role: 'STAFF',
      locale: 'en',
    });
    expect(event.actor).toEqual({ userId: state.adminId });
  }, 60_000);

  it('duplicates fail with typed reasons; a non-admin and an unknown actor are forbidden', async () => {
    const byEmail = await rpc.request<{ ok: boolean; reason?: string }>(
      '',
      AUTH_USER_CREATE_RPC,
      {
        actor: { userId: state.adminId },
        email: 'NEW.STAFF@example.com',
        phone: '+9647709998887',
        fullName: 'Impostor',
      },
    );
    expect(byEmail).toEqual({ ok: false, reason: 'duplicate_email' });

    const byPhone = await rpc.request<{ ok: boolean; reason?: string }>(
      '',
      AUTH_USER_CREATE_RPC,
      {
        actor: { userId: state.adminId },
        email: 'other.person@example.com',
        phone: STAFF_PHONE,
        fullName: 'Impostor',
      },
    );
    expect(byPhone).toEqual({ ok: false, reason: 'duplicate_phone' });

    // Only the staff member exists besides the admin.
    expect(await prisma.user.count()).toBe(2);
    expect(
      captured.filter((e) => e.type === 'auth.user.created.v1'),
    ).toHaveLength(1);

    // A self-invented "admin" id gets nothing — auth re-verifies the actor
    // against its own database.
    const impostor = '018f0000-0000-7cc2-9d3e-0000000000e1';
    const refused = await rpc.request<{ ok: boolean; reason?: string }>(
      '',
      AUTH_USERS_LIST_RPC,
      { actor: { userId: impostor } },
    );
    expect(refused).toEqual({ ok: false, reason: 'forbidden' });
    const refusedCreate = await rpc.request<{ ok: boolean; reason?: string }>(
      '',
      AUTH_USER_CREATE_RPC,
      {
        actor: { userId: impostor },
        email: 'sneaky@bkdash.local',
        phone: '+9647708889991',
        fullName: 'Sneaky',
      },
    );
    expect(refusedCreate).toEqual({ ok: false, reason: 'forbidden' });
    expect(await prisma.user.count()).toBe(2);
  }, 30_000);

  it('the staff logs in over OTP: PENDING→ACTIVE and the token carries the granted permissions', async () => {
    const requestResponse = await rpc.request<{ ok: boolean }>(
      '',
      AUTH_OTP_REQUEST_RPC,
      { email: STAFF_EMAIL },
    );
    expect(requestResponse).toEqual({ ok: true });

    const summary = await waitFor(async () => {
      const { messages } = await mailpitMessages(mailpit.apiUrl);
      const match = messages.find((m) =>
        m.To.some((t) => t.Address.toLowerCase() === STAFF_EMAIL),
      );
      return match ?? null;
    }, 'the OTP email for the staff');
    const detail = await mailpitDetail(mailpit.apiUrl, summary.ID);
    const code = detail.Text.match(/code is:\s*(\d{4,10})/)?.[1];
    expect(code).toBeDefined();

    const success = await rpc.request<{
      ok: boolean;
      accessToken?: string;
      refreshToken?: string;
    }>('', AUTH_OTP_VERIFY_RPC, { email: STAFF_EMAIL, code: code! });

    expect(success.ok).toBe(true);
    state.staffAccessToken = success.accessToken!;
    state.staffRefreshToken = success.refreshToken!;

    const { payload } = await jwtVerify(
      state.staffAccessToken,
      createPublicKey(publicPemGlobal),
    );
    expect(payload['sub']).toBe(state.staffId);
    expect(payload['role']).toBe('STAFF');
    expect(payload['permissions']).toEqual(['sales:read', 'inventory:read']);

    const user = await prisma.user.findUnique({
      where: { id: state.staffId },
      select: { status: true },
    });
    expect(user?.status).toBe('ACTIVE');
  }, 90_000);

  it('ONLY ADMIN manages users — the ACTIVE staff actor is refused everywhere', async () => {
    const staffActor = { actor: { userId: state.staffId } };

    expect(
      await rpc.request<{ ok: boolean; reason?: string }>(
        '',
        AUTH_USER_CREATE_RPC,
        {
          ...staffActor,
          email: 'nope@bkdash.local',
          phone: '+9647707776665',
          fullName: 'Nope',
        },
      ),
    ).toEqual({ ok: false, reason: 'forbidden' });
    expect(
      await rpc.request<{ ok: boolean; reason?: string }>(
        '',
        AUTH_USER_SET_PERMISSIONS_RPC,
        { ...staffActor, userId: state.staffId, permissions: [] },
      ),
    ).toEqual({ ok: false, reason: 'forbidden' });
    expect(
      await rpc.request<{ ok: boolean; reason?: string }>(
        '',
        AUTH_USER_SET_STATUS_RPC,
        { ...staffActor, userId: state.staffId, status: 'SUSPENDED' },
      ),
    ).toEqual({ ok: false, reason: 'forbidden' });
    expect(
      await rpc.request<{ ok: boolean; reason?: string }>(
        '',
        AUTH_USERS_LIST_RPC,
        staffActor,
      ),
    ).toEqual({ ok: false, reason: 'forbidden' });

    // Nothing changed: still two users, still the granted set.
    expect(await prisma.user.count()).toBe(2);
    expect(
      await prisma.userPermission.count({ where: { userId: state.staffId } }),
    ).toBe(2);
  }, 30_000);

  it('users.list answers the paged admin view with the EFFECTIVE permission set', async () => {
    const response = await rpc.request<{
      ok: boolean;
      reason?: string;
      users?: Array<{
        id: string;
        role: string;
        status: string;
        permissions: string[];
      }>;
      total?: number;
    }>('', AUTH_USERS_LIST_RPC, {
      actor: { userId: state.adminId },
      limit: 10,
    });

    expect(response.ok).toBe(true);
    expect(response.total).toBe(2);
    expect(response.users).toHaveLength(2);
    const listed = response.users!.find((u) => u.id === state.staffId)!;
    expect(listed.status).toBe('ACTIVE');
    expect(listed.permissions).toEqual(['sales:read', 'inventory:read']);
    const adminListed = response.users!.find((u) => u.id === state.adminId)!;
    // ADMIN's effective set is empty — the catalog is implicit.
    expect(adminListed.permissions).toEqual([]);

    const filtered = await rpc.request<{ ok: boolean; total?: number }>(
      '',
      AUTH_USERS_LIST_RPC,
      { actor: { userId: state.adminId }, role: 'STAFF' },
    );
    expect(filtered).toMatchObject({ ok: true, total: 1 });
  }, 30_000);

  it('by-permission returns exactly the ACTIVE holders (STAFF rows + implicit ADMINs)', async () => {
    const response = await rpc.request<{
      ok: boolean;
      permission?: string;
      emails?: string[];
      users?: Array<{ userId: string; email: string; locale: string }>;
    }>('', AUTH_USERS_BY_PERMISSION_RPC, { permission: 'inventory:read' });

    expect(response).toEqual({
      ok: true,
      permission: 'inventory:read',
      emails: [ADMIN_EMAIL, STAFF_EMAIL].sort(), // both hold it, sorted
      users: [
        { userId: expect.any(String), email: ADMIN_EMAIL, locale: 'ar' },
        { userId: expect.any(String), email: STAFF_EMAIL, locale: 'en' },
      ],
    });

    const nobodyButAdmin = await rpc.request<{
      ok: boolean;
      emails?: string[];
      users?: Array<{ userId: string; email: string; locale: string }>;
    }>('', AUTH_USERS_BY_PERMISSION_RPC, { permission: 'rates:write' });
    expect(nobodyButAdmin.emails).toEqual([ADMIN_EMAIL]);
    expect(nobodyButAdmin.users).toEqual([
      { userId: expect.any(String), email: ADMIN_EMAIL, locale: 'ar' },
    ]);
  }, 30_000);

  it('set-permissions replaces the set; the NEXT REFRESH re-resolves it', async () => {
    const response = await rpc.request<{
      ok: boolean;
      permissions?: string[];
    }>(
      '',
      AUTH_USER_SET_PERMISSIONS_RPC,
      {
        actor: { userId: state.adminId },
        userId: state.staffId,
        permissions: ['sales:read'], // inventory:read revoked
      },
    );
    expect(response).toEqual({
      ok: true,
      userId: state.staffId,
      permissions: ['sales:read'],
    });

    // The permission change itself emits NO event — the propagation
    // mechanism is the fresh access token at the next refresh (M1.5).
    expect(
      captured.filter((e) => e.type === 'auth.user.status-changed.v1'),
    ).toHaveLength(0);

    // The staff refreshes: the new access token carries the NEW set.
    const refreshed = await rpc.request<{
      ok: boolean;
      accessToken?: string;
      refreshToken?: string;
    }>('', AUTH_REFRESH_RPC, { refreshToken: state.staffRefreshToken });
    expect(refreshed.ok).toBe(true);

    const { payload } = await jwtVerify(
      refreshed.accessToken!,
      createPublicKey(publicPemGlobal),
    );
    expect(payload['role']).toBe('STAFF');
    expect(payload['permissions']).toEqual(['sales:read']);
    state.staffRefreshToken = refreshed.refreshToken!;
    state.staffAccessToken = refreshed.accessToken!;
  }, 60_000);

  it('SUSPENDING the staff revokes the sessions and the refresh token is INVALID', async () => {
    const response = await rpc.request<{
      ok: boolean;
      status?: string;
      reason?: string;
    }>(
      '',
      AUTH_USER_SET_STATUS_RPC,
      {
        actor: { userId: state.adminId },
        userId: state.staffId,
        status: 'SUSPENDED',
      },
    );
    expect(response).toEqual({
      ok: true,
      userId: state.staffId,
      status: 'SUSPENDED',
    });

    // The status changed; every refresh row of the user is dead.
    const user = await prisma.user.findUnique({
      where: { id: state.staffId },
      select: { status: true },
    });
    expect(user?.status).toBe('SUSPENDED');
    const rows = await prisma.refreshToken.findMany({
      where: { userId: state.staffId },
    });
    expect(rows.length).toBeGreaterThanOrEqual(1);
    for (const row of rows) {
      expect(row.revokedAt).toBeInstanceOf(Date);
    }

    // THE VERIFY ITEM: the (revoked) refresh token is INVALID — the M1.5
    // reuse answer is the precise `revoked` reason, with the family
    // already dead (nothing more to revoke).
    const refresh = await rpc.request<{ ok: boolean; reason?: string }>(
      '',
      AUTH_REFRESH_RPC,
      { refreshToken: state.staffRefreshToken },
    );
    expect(refresh).toEqual({ ok: false, reason: 'revoked' });

    // The STATUS_CHANGED audit with the transition.
    expect(
      await prisma.authEvent.count({
        where: { userId: state.staffId, type: 'STATUS_CHANGED' },
      }),
    ).toBe(1);

    // BOTH events arrive through the outbox: the transition for
    // sales/gateway and the user-wide revocation for the gateway.
    await eventually(
      async () =>
        captured.some(
          (e) =>
            e.type === 'auth.user.status-changed.v1' &&
            e.data['to'] === 'SUSPENDED',
        ) &&
        captured.some(
          (e) =>
            e.type === 'auth.session.revoked.v1' &&
            e.data['userId'] === state.staffId,
        ),
      'the suspension events',
    );
    const statusEvent = captured.find(
      (e) =>
        e.type === 'auth.user.status-changed.v1' && e.data['to'] === 'SUSPENDED',
    )!;
    expect(statusEvent.data).toEqual({
      userId: state.staffId,
      from: 'ACTIVE',
      to: 'SUSPENDED',
    });
    expect(statusEvent.actor).toEqual({ userId: state.adminId });
    const revokedEvent = captured.find(
      (e) =>
        e.type === 'auth.session.revoked.v1' &&
        e.data['userId'] === state.staffId,
    )!;
    expect(revokedEvent.actor).toEqual({ userId: state.adminId });
  }, 60_000);

  it('activating the staff emits the reverse transition and restores the holder set', async () => {
    const response = await rpc.request<{ ok: boolean; status?: string }>(
      '',
      AUTH_USER_SET_STATUS_RPC,
      {
        actor: { userId: state.adminId },
        userId: state.staffId,
        status: 'ACTIVE',
      },
    );
    expect(response).toEqual({
      ok: true,
      userId: state.staffId,
      status: 'ACTIVE',
    });

    // The reverse transition through the outbox.
    await eventually(
      async () =>
        captured.some(
          (e) =>
            e.type === 'auth.user.status-changed.v1' &&
            e.data['to'] === 'ACTIVE',
        ),
      'the activation event',
    );
    const event = captured.find(
      (e) =>
        e.type === 'auth.user.status-changed.v1' && e.data['to'] === 'ACTIVE',
    )!;
    expect(event.data).toEqual({
      userId: state.staffId,
      from: 'SUSPENDED',
      to: 'ACTIVE',
    });

    // Idempotent: activating an ACTIVE user answers ok with NO new event.
    const before = captured.filter(
      (e) => e.type === 'auth.user.status-changed.v1',
    ).length;
    const again = await rpc.request<{ ok: boolean; status?: string }>(
      '',
      AUTH_USER_SET_STATUS_RPC,
      {
        actor: { userId: state.adminId },
        userId: state.staffId,
        status: 'ACTIVE',
      },
    );
    expect(again).toEqual({ ok: true, userId: state.staffId, status: 'ACTIVE' });
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(
      captured.filter((e) => e.type === 'auth.user.status-changed.v1'),
    ).toHaveLength(before);

    // The staff is an ACTIVE holder again.
    const holders = await rpc.request<{ ok: boolean; emails?: string[] }>(
      '',
      AUTH_USERS_BY_PERMISSION_RPC,
      { permission: 'sales:read' },
    );
    expect(holders.emails).toEqual([ADMIN_EMAIL, STAFF_EMAIL].sort());
  }, 60_000);

  it('left the audit trail exactly as the flows dictate', async () => {
    const staffEvents = await prisma.authEvent.findMany({
      where: { userId: state.staffId },
      orderBy: { createdAt: 'asc' },
      select: { type: true },
    });
    expect(staffEvents.map((e) => e.type)).toEqual([
      'USER_CREATED',
      'OTP_REQUESTED',
      'OTP_VERIFIED',
      'LOGIN',
      'PERMISSIONS_CHANGED',
      'STATUS_CHANGED', // the suspension
      // Presenting the revoked refresh token IS reuse (M1.5): the answer
      // is `revoked` and the attempt is audited as reuse detection.
      'TOKEN_REUSE_DETECTED',
      'STATUS_CHANGED', // the activation
    ]);
  }, 30_000);
});
