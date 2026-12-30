import { spawn, spawnSync } from 'node:child_process';
import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DynamicModule, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SignJWT } from 'jose';
import type { App } from 'supertest/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ALL_PERMISSIONS, AllExceptionsFilter, createLogger, type AppConfig } from '@bkdash/common';
import { configureMoney } from '@bkdash/money';
import {
  startPostgres,
  startRabbitMq,
  startRedis,
  type StartedPostgres,
  type StartedRabbitMq,
  type StartedRedis,
} from '@bkdash/testing';

// Relative imports on purpose: the e2e exercises the gateway's OWN wiring
// against the real services (the M1.9 pattern).
import { AppModule as GatewayModule } from '../src/app.module.js';
import { loadGatewayAuthConfig } from '../src/auth/gateway-auth.config.js';
import { loadGatewayRuntimeConfig } from '../src/gateway-runtime.config.js';
import { configureGatewayApp } from '../src/gateway.setup.js';
import { AppModule as InventoryModule } from '../../inventory/src/app.module.js';
import { AppModule as ProcurementModule } from '../../procurement/src/app.module.js';
import { AppModule as SalesModule } from '../../sales/src/app.module.js';
import { AppModule as FinanceModule } from '../../finance/src/app.module.js';
import { PrismaService as InventoryPrisma } from '../../inventory/src/prisma/prisma.service.js';

const KID = 'e2e-key-1';
const ISSUER = 'bkdash-auth';
const ADMIN_SUB = '0190f0aa-0000-7000-8000-0000000000ad';
const SID = '0190f0aa-0000-7000-8000-0000000000c1';

const config: AppConfig = {
  port: 0,
  logLevel: 'silent',
  baseCurrency: 'SYP',
  secondaryCurrency: 'USD',
  factoryTimezone: 'Asia/Damascus',
  payrollOvertimeCoefficient: 1.5,
  money: { amountDecimals: 2, priceDecimals: 6, quantityDecimals: 3 },
  pagination: { defaultLimit: 50, maxLimit: 200 },
};

const BUSINESS_DATE = '2026-01-01';

/**
 * M7.5 verification (docs/tasks/m7.md): the go-live import of flow 5 of
 * 13-flows.md, driven as the operator drives it — `scripts/go-live.mjs`
 * against the Gateway over real HTTP, with the inventory, procurement, sales
 * and finance services behind it and their own databases.
 *
 * The script is a child process, not a function call, so the test covers what
 * an operator gets: the plan report, the exit codes, the second run that adds
 * nothing, and the ledgers the import left behind.
 */
describe('go-live import (e2e)', () => {
  let inventoryDb: StartedPostgres;
  let procurementDb: StartedPostgres;
  let salesDb: StartedPostgres;
  let financeDb: StartedPostgres;
  let rabbit: StartedRabbitMq;
  let redis: StartedRedis;
  let inventoryApp: INestApplication;
  let procurementApp: INestApplication;
  let salesApp: INestApplication;
  let financeApp: INestApplication;
  let gateway: INestApplication<App>;
  let signingKey: ReturnType<typeof createPrivateKey>;
  let adminToken: string;
  let origin = '';
  const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');
  const samples = path.join(repoRoot, 'scripts', 'go-live-samples');

  function migrate(app: 'inventory' | 'procurement' | 'sales' | 'finance', url: string): void {
    const result = spawnSync(process.execPath, ['scripts/prisma-loop.mjs', 'migrate-deploy', app], {
      cwd: repoRoot,
      env: { ...process.env, [`${app.toUpperCase()}_DATABASE_URL`]: url },
      encoding: 'utf8',
    });
    if (result.status !== 0) {
      throw new Error(`prisma-loop ${app} failed:\n${result.stdout}\n${result.stderr}`);
    }
  }

  /**
   * One run of the CLI, as an operator would start it. Spawned asynchronously
   * on purpose: this process also serves the Gateway the script talks to, and a
   * synchronous child would block the event loop that has to answer it.
   */
  function runImport(args: string[]): Promise<{ status: number | null; out: string }> {
    return new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        ['scripts/go-live.mjs', ...args, `--gateway=${origin}`, `--token=${adminToken}`],
        { cwd: repoRoot, env: { ...process.env } },
      );
      let out = '';
      child.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString();
      });
      child.stderr.on('data', (chunk: Buffer) => {
        out += chunk.toString();
      });
      child.on('close', (status) => resolve({ status, out }));
    });
  }

  beforeAll(async () => {
    configureMoney({
      base: { code: 'SYP', decimals: 0 },
      secondary: { code: 'USD', decimals: 2 },
    });
    inventoryDb = await startPostgres();
    procurementDb = await startPostgres();
    salesDb = await startPostgres();
    financeDb = await startPostgres();
    rabbit = await startRabbitMq();
    redis = await startRedis();
    migrate('inventory', inventoryDb.url);
    migrate('procurement', procurementDb.url);
    migrate('sales', salesDb.url);
    migrate('finance', financeDb.url);

    const logger = createLogger({ level: 'silent' });
    const boot = async (dynamic: DynamicModule) => {
      const app = (
        await Test.createTestingModule({ imports: [dynamic] }).compile()
      ).createNestApplication();
      await app.init();
      return app;
    };

    const options = (prismaUrl: string) => ({
      config,
      logger,
      prismaUrl,
      rabbitUrl: rabbit.url,
    });
    inventoryApp = await boot(InventoryModule.forRoot(options(inventoryDb.url)));
    procurementApp = await boot(ProcurementModule.forRoot(options(procurementDb.url)));
    salesApp = await boot(SalesModule.forRoot(options(salesDb.url)));
    financeApp = await boot(FinanceModule.forRoot(options(financeDb.url)));

    // The units the catalogue is seeded with (deploy/k8s/base/migrations).
    const inventoryPrisma = inventoryApp.get(InventoryPrisma);
    await inventoryPrisma.unit.createMany({
      data: [
        { code: 'PCS', name: 'Piece', kind: 'COUNT' },
        { code: 'KG', name: 'Kilogram', kind: 'WEIGHT' },
      ],
    });

    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });
    signingKey = createPrivateKey(privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    const auth = loadGatewayAuthConfig({
      GATEWAY_JWT_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      GATEWAY_JWT_KID: KID,
      GATEWAY_JWT_ISSUER: ISSUER,
    });

    process.env['GATEWAY_REDIS_URL'] = redis.url;
    gateway = (
      await Test.createTestingModule({
        imports: [
          GatewayModule.forRoot({
            config,
            logger,
            auth,
            runtime: loadGatewayRuntimeConfig({
              GATEWAY_RABBITMQ_URL: rabbit.url,
              GATEWAY_ACCESS_TOKEN_TTL_SECONDS: '900',
              GATEWAY_RATE_LIMIT_IP: '1000',
              GATEWAY_RATE_LIMIT_USER: '1000',
              GATEWAY_RATE_LIMIT_OTP: '100',
            }),
          }),
        ],
      }).compile()
    ).createNestApplication();
    gateway.useGlobalFilters(new AllExceptionsFilter(logger));
    configureGatewayApp(gateway, auth.cors);
    await gateway.init();
    delete process.env['GATEWAY_REDIS_URL'];
    // The script talks HTTP, so the app has to listen on a real port.
    await gateway.listen(0, '127.0.0.1');
    origin = await gateway.getUrl();

    adminToken = await new SignJWT({
      role: 'ADMIN',
      permissions: [...ALL_PERMISSIONS],
      sid: SID,
    })
      .setProtectedHeader({ alg: 'RS256', kid: KID, typ: 'JWT' })
      .setSubject(ADMIN_SUB)
      .setIssuer(ISSUER)
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(signingKey);
  }, 180_000);

  afterAll(async () => {
    await gateway?.close();
    await financeApp?.close();
    await salesApp?.close();
    await procurementApp?.close();
    await inventoryApp?.close();
    await redis?.stop();
    await rabbit?.stop();
    await financeDb?.stop();
    await salesDb?.stop();
    await procurementDb?.stop();
    await inventoryDb?.stop();
  });

  /** Bearer token for the reads the assertions do over HTTP. */
  async function get(route: string): Promise<Record<string, unknown>> {
    const response = await fetch(`${origin}${route}`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(response.status).toBe(200);
    return (await response.json()) as Record<string, unknown>;
  }

  const cli = (args: string[]) => runImport([`--dir=${samples}`, ...args]);

  it('plans the sample folder without writing', async () => {
    const { status, out } = await cli(['--dry-run', `--business-date=${BUSINESS_DATE}`]);
    expect(out).toContain('DRY RUN — every row is valid; nothing was written.');
    expect(out).toContain('categories.csv');
    expect(status).toBe(0);
  });

  it('imports the samples', async () => {
    const { status, out } = await cli([`--business-date=${BUSINESS_DATE}`]);
    expect(out).toContain('DONE — 16 row(s) written, 0 already there, 0 failed.');
    expect(status).toBe(0);
  });

  it('adds nothing when the same folder is imported again', async () => {
    const { status, out } = await cli([`--business-date=${BUSINESS_DATE}`]);
    expect(out).toContain('DONE — 0 row(s) written, 16 already there, 0 failed.');
    expect(status).toBe(0);
  });

  it('left the opening state the files describe', async () => {
    const balance = await get('/v1/stock/balances?search=GL-TANK-1000');
    const row = (balance.balances as Array<Record<string, unknown>>)[0];
    // 12 counted. The token holds costs:read, so the average is there too and
    // proves the OPENING line's unit cost reached it.
    expect(Number(row?.onHand)).toBe(12);
    expect(Number(row?.avgCostBase)).toBe(350_000);

    const accounts = await get('/v1/accounts?currency=SYP');
    const cash = (accounts.accounts as Array<Record<string, unknown>>).find(
      (account) => account.code === 'GL-CASH-SYP',
    );
    expect(Number(cash?.openingBalance)).toBe(1_500_000);
    expect(Number(cash?.balance)).toBe(1_500_000);

    const customers = await get('/v1/customers?search=GL-CUS-01');
    const customerId = (customers.customers as Array<Record<string, unknown>>)[0]
      ?.customerId as string;
    const statement = await get(`/v1/customers/${customerId}/statement?currency=SYP`);
    expect(Number(statement.closingBalance)).toBe(1_250_000);

    const suppliers = await get('/v1/suppliers?search=GL-SUP-01');
    const supplierId = (suppliers.suppliers as Array<Record<string, unknown>>)[0]
      ?.supplierId as string;
    const payable = await get(`/v1/suppliers/${supplierId}/statement?currency=SYP`);
    expect(Number(payable.closingBalance)).toBe(800_000);
  });

  it('reports the deliberate errors of a broken folder', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'go-live-'));
    cpSync(samples, folder, { recursive: true });
    const items = readFileSync(path.join(folder, 'items.csv'), 'utf8');
    writeFileSync(path.join(folder, 'items.csv'), items.replace(',PCS,', ',LTRS,'));
    const stock = readFileSync(path.join(folder, 'stock.csv'), 'utf8');
    writeFileSync(path.join(folder, 'stock.csv'), `${stock}GL-NOPE-01,5,1000\n`);

    const { status, out } = await runImport([
      `--dir=${folder}`,
      '--dry-run',
      `--business-date=${BUSINESS_DATE}`,
    ]);
    expect(status).toBe(1);
    expect(out).toContain('unknown unit "LTRS"');
    expect(out).toContain('unknown item "GL-NOPE-01"');
    expect(out).toContain('nothing was written');
    expect(out).toContain('accounts.csv');
  });

  it('requires an image key on every item row', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'go-live-'));
    cpSync(samples, folder, { recursive: true });
    const items = readFileSync(path.join(folder, 'items.csv'), 'utf8').trimEnd().split('\n');
    const cells = items[1].split(',');
    cells[cells.length - 1] = '';
    const blankImage = [items[0], cells.join(','), ...items.slice(2)];
    writeFileSync(path.join(folder, 'items.csv'), `${blankImage.join('\n')}\n`);

    const { status, out } = await runImport([
      `--dir=${folder}`,
      '--dry-run',
      `--business-date=${BUSINESS_DATE}`,
    ]);
    expect(status).toBe(1);
    expect(out).toContain('imageKey is required');
    expect(out).toContain('nothing was written');
  });
});
