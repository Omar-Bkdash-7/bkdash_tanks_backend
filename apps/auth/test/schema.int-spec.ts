import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

// Relative imports on purpose: the M1.1 integration test exercises the
// auth service's OWN PrismaService and its migration (the M0.6 pattern of
// record, ADR-002).
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

/**
 * M1.1 verification (docs/tasks/m1.md): the auth migration creates
 * `users`, `user_permissions`, `refresh_tokens` and `auth_events` plus the
 * outbox table exactly as in docs/design/04-auth.md, with the unique
 * constraints (email, phone, tokenHash), the designed indexes and the
 * cascade delete on user_permissions — and the bootstrap seed is
 * idempotent: running it twice creates exactly one ADMIN.
 */
describe('auth schema + bootstrap seed (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let postgres: StartedPostgres;

  const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

  /**
   * The seed runs through the repository's own path (`npm run db:seed --
   * auth` → `prisma db seed` → apps/auth/prisma/seed.mjs), so the test
   * covers the wiring as well as the SQL.
   */
  function runSeed(): ReturnType<typeof spawnSync> {
    return spawnSync(
      process.execPath,
      ['scripts/prisma-loop.mjs', 'db-seed', 'auth'],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          AUTH_DATABASE_URL: postgres.url,
          BOOTSTRAP_ADMIN_EMAIL: 'admin@example.test',
          BOOTSTRAP_ADMIN_PHONE: '+9647701234567',
        },
        encoding: 'utf8',
      },
    );
  }

  beforeAll(async () => {
    postgres = await startPostgres();

    // "A test app applies its migration": use the repository's own deploy
    // path (the same command CI and containers run).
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

    const moduleRef = await Test.createTestingModule({
      imports: [PrismaModule.forRoot({ url: postgres.url })],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);
  });

  it('creates the four auth tables beside the six common tables', async () => {
    const rows = await prisma.$queryRawUnsafe<Array<{ table_name: string }>>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
       ORDER BY table_name`,
    );
    // `_prisma_migrations` is Prisma's own bookkeeping table.
    const tables = rows
      .map((row) => row['table_name'])
      .filter((name) => name !== '_prisma_migrations')
      .sort();
    expect(tables).toEqual([
      'audit_trail',
      'auth_events',
      'document_sequences',
      'idempotency_keys',
      'outbox_events',
      'processed_messages',
      'refresh_tokens',
      'status_history',
      'user_permissions',
      'users',
    ]);
  });

  it('applies the designed defaults on users', async () => {
    const user = await prisma.user.create({
      data: {
        email: 'defaults@example.test',
        phone: '+9647700000000',
        fullName: 'Defaults',
        role: 'CUSTOMER',
      },
    });
    // PENDING (invited or self-registered) and `ar` (default locale).
    expect(user.status).toBe('PENDING');
    expect(user.locale).toBe('ar');
    await prisma.user.delete({ where: { id: user.id } });
  });

  it('rejects a duplicate email with the unique constraint', async () => {
    const first = await prisma.user.create({
      data: {
        email: 'dup@example.test',
        phone: '+9647700000011',
        fullName: 'Dup First',
        role: 'CUSTOMER',
      },
    });

    let error: { code?: string } | undefined;
    try {
      await prisma.user.create({
        data: {
          email: first.email, // same email, different phone
          phone: '+9647700000012',
          fullName: 'Dup Second',
          role: 'CUSTOMER',
        },
      });
    } catch (caught) {
      error = caught as { code?: string };
    }
    expect(error?.code).toBe('P2002');
    expect(String(error)).toContain('users_email_key');
  });

  it('rejects a duplicate phone with the unique constraint', async () => {
    let error: { code?: string } | undefined;
    try {
      await prisma.user.create({
        data: {
          email: 'other@example.test', // different email, same phone
          phone: '+9647700000011',
          fullName: 'Dup Third',
          role: 'CUSTOMER',
        },
      });
    } catch (caught) {
      error = caught as { code?: string };
    }
    expect(error?.code).toBe('P2002');
    expect(String(error)).toContain('users_phone_key');
  });

  it('deletes user_permissions when their user is deleted (cascade)', async () => {
    const staff = await prisma.user.create({
      data: {
        email: 'staff@example.test',
        phone: '+9647700000021',
        fullName: 'Staff',
        role: 'STAFF',
      },
    });
    await prisma.userPermission.create({
      data: {
        userId: staff.id,
        permission: 'inventory:read',
        grantedBy: staff.id,
      },
    });

    await prisma.user.delete({ where: { id: staff.id } });

    const left = await prisma.userPermission.findMany({
      where: { userId: staff.id },
    });
    expect(left).toEqual([]);
  });

  it('creates exactly the indexes of docs/design/04-auth.md', async () => {
    const rows = await prisma.$queryRawUnsafe<
      Array<{ indexname: string; indexdef: string }>
    >(
      `SELECT indexname, indexdef FROM pg_indexes
       WHERE schemaname = 'public'
         AND tablename IN ('users', 'user_permissions', 'refresh_tokens', 'auth_events')
       ORDER BY indexname`,
    );
    // Primary keys support the models; every remaining index is a designed
    // one (unique business keys + the (role, status) / foreign-key /
    // (type, createdAt) list filters). No extra or missing index.
    const names = rows
      .map((row) => row.indexname)
      .filter((name) => !name.endsWith('_pkey'))
      .sort();
    expect(names).toEqual([
      'auth_events_created_at_idx',
      'auth_events_type_created_at_idx',
      'auth_events_user_id_created_at_idx',
      'refresh_tokens_expires_at_idx',
      'refresh_tokens_family_id_idx',
      'refresh_tokens_token_hash_key',
      'refresh_tokens_user_id_idx',
      'users_email_key',
      'users_phone_key',
      'users_role_status_idx',
    ]);
    // The unique business keys really are UNIQUE.
    for (const unique of ['users_email_key', 'users_phone_key', 'refresh_tokens_token_hash_key']) {
      const def = rows.find((row) => row.indexname === unique)?.indexdef ?? '';
      expect(def).toContain('UNIQUE');
    }
  });

  it('seed is idempotent: running it twice creates exactly one ADMIN', async () => {
    const first = runSeed();
    expect(first.status).toBe(0);
    expect(first.stdout).toContain(
      'seed: bootstrap ADMIN created (admin@example.test)',
    );

    const second = runSeed();
    expect(second.status).toBe(0);
    expect(second.stdout).toContain(
      'seed: bootstrap admin already exists (admin@example.test',
    );

    const admins = await prisma.user.findMany({
      where: { email: 'admin@example.test' },
    });
    expect(admins).toHaveLength(1);
    expect(admins[0].role).toBe('ADMIN');
    // The bootstrap admin is provisioned ACTIVE, not PENDING — it is
    // created by the operator, not invited (decision of record in ADR-009).
    expect(admins[0].status).toBe('ACTIVE');
    // Time-ordered uuid(7) id, like every other row (steering convention).
    expect(admins[0].id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });
});
