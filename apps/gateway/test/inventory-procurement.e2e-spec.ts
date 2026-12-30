import { spawnSync } from 'node:child_process';
import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SignJWT } from 'jose';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ALL_PERMISSIONS, AllExceptionsFilter, createLogger, type AppConfig } from '@bkdash/common';
import { configureMoney } from '@bkdash/money';
import {
  startMinio,
  startPostgres,
  startRabbitMq,
  startRedis,
  type StartedMinio,
  type StartedPostgres,
  type StartedRabbitMq,
  type StartedRedis,
} from '@bkdash/testing';

// Relative imports on purpose: the e2e exercises the gateway's OWN wiring
// against the real inventory and procurement services (the M1.9 pattern).
import { AppModule as GatewayModule } from '../src/app.module.js';
import { loadGatewayAuthConfig } from '../src/auth/gateway-auth.config.js';
import { loadGatewayRuntimeConfig } from '../src/gateway-runtime.config.js';
import { configureGatewayApp } from '../src/gateway.setup.js';
import { AppModule as InventoryModule } from '../../inventory/src/app.module.js';
import { PrismaService as InventoryPrisma } from '../../inventory/src/prisma/prisma.service.js';
import { AppModule as ProcurementModule } from '../../procurement/src/app.module.js';

const KID = 'e2e-key-1';
const ISSUER = 'bkdash-auth';
const ADMIN_SUB = '0190f0aa-0000-7000-8000-0000000000ad';
const STAFF_SUB = '0190f0aa-0000-7000-8000-0000000000af';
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

/**
 * M2.11 verification (docs/tasks/m2.md): the inventory and procurement routes
 * over REAL HTTP, with both services behind RabbitMQ and their own databases:
 *
 *   create an item + a supplier → draft a purchase invoice → confirm it →
 *   read the balance and the average through the gateway,
 *
 * plus the cost rule: a STAFF token without `costs:read` reads the same
 * balance with no cost fields, and the item list is served from its short
 * cache until a write clears it.
 */
describe('gateway inventory and procurement routes (e2e)', () => {
  let inventoryDb: StartedPostgres;
  let procurementDb: StartedPostgres;
  let rabbit: StartedRabbitMq;
  let redis: StartedRedis;
  let minio: StartedMinio;
  let inventoryApp: INestApplication;
  let procurementApp: INestApplication;
  let gateway: INestApplication<App>;
  let signingKey: ReturnType<typeof createPrivateKey>;
  let adminToken: string;
  let staffToken: string;
  const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

  const state: { itemId: string; supplierId: string; invoiceId: string } = {
    itemId: '',
    supplierId: '',
    invoiceId: '',
  };

  const http = () => request(gateway.getHttpServer());

  const mint = async (claims: {
    sub: string;
    role: 'ADMIN' | 'STAFF';
    permissions: string[];
  }): Promise<string> =>
    new SignJWT({
      role: claims.role,
      permissions: claims.permissions,
      sid: SID,
    })
      .setProtectedHeader({ alg: 'RS256', kid: KID, typ: 'JWT' })
      .setSubject(claims.sub)
      .setIssuer(ISSUER)
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(signingKey);

  function migrate(app: 'inventory' | 'procurement', url: string): void {
    const result = spawnSync(process.execPath, ['scripts/prisma-loop.mjs', 'migrate-deploy', app], {
      cwd: repoRoot,
      env: { ...process.env, [`${app.toUpperCase()}_DATABASE_URL`]: url },
      encoding: 'utf8',
    });
    if (result.status !== 0) {
      throw new Error(`prisma-loop ${app} failed:\n${result.stdout}\n${result.stderr}`);
    }
  }

  async function waitForBalance(token: string) {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const response = await http()
        .get('/v1/stock/balances?search=E2E-RAW')
        .set('authorization', `Bearer ${token}`);
      expect(response.status).toBe(200);
      const row = (response.body.balances as Array<Record<string, unknown>>)[0];
      if (row && row.onHand === '10') {
        return response.body as {
          balances: Array<Record<string, unknown>>;
          costsVisible: boolean;
        };
      }
      if (Date.now() > deadline) {
        throw new Error('timed out waiting for the purchase movement');
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  beforeAll(async () => {
    configureMoney({
      base: { code: 'SYP', decimals: 0 },
      secondary: { code: 'USD', decimals: 2 },
    });
    inventoryDb = await startPostgres();
    procurementDb = await startPostgres();
    rabbit = await startRabbitMq();
    redis = await startRedis();
    minio = await startMinio();
    migrate('inventory', inventoryDb.url);
    migrate('procurement', procurementDb.url);

    const logger = createLogger({ level: 'silent' });

    // The inventory runner builds its image storage from the environment when
    // its RPC session opens during app init, so point it at the real MinIO
    // container for this boot and restore the environment afterwards.
    const minioEnv = {
      MINIO_ENDPOINT: minio.endpoint,
      MINIO_PUBLIC_ENDPOINT: minio.endpoint,
      MINIO_ACCESS_KEY: minio.accessKey,
      MINIO_SECRET_KEY: minio.secretKey,
      MINIO_BUCKET: 'bkdash-item-images',
    };
    const previousMinioEnv = Object.fromEntries(
      Object.keys(minioEnv).map((name) => [name, process.env[name]]),
    );
    Object.assign(process.env, minioEnv);
    inventoryApp = (
      await Test.createTestingModule({
        imports: [
          InventoryModule.forRoot({
            config,
            logger,
            prismaUrl: inventoryDb.url,
            rabbitUrl: rabbit.url,
          }),
        ],
      }).compile()
    ).createNestApplication();
    await inventoryApp.init();
    for (const [name, previous] of Object.entries(previousMinioEnv)) {
      if (previous === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = previous;
      }
    }

    // The catalogue needs its units before an item can name one (the seed's
    // concern; the e2e inserts the one it uses).
    const inventoryPrisma = inventoryApp.get(InventoryPrisma);
    await inventoryPrisma.unit.create({
      data: { code: 'KG', name: 'Kilogram', kind: 'WEIGHT' },
    });

    procurementApp = (
      await Test.createTestingModule({
        imports: [
          ProcurementModule.forRoot({
            config,
            logger,
            prismaUrl: procurementDb.url,
            rabbitUrl: rabbit.url,
          }),
        ],
      }).compile()
    ).createNestApplication();
    await procurementApp.init();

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

    // The gateway's permission guard reads the CLAIM, so the admin token
    // carries the whole catalogue (auth resolves it that way for ADMIN).
    adminToken = await mint({
      sub: ADMIN_SUB,
      role: 'ADMIN',
      permissions: [...ALL_PERMISSIONS],
    });
    staffToken = await mint({
      sub: STAFF_SUB,
      role: 'STAFF',
      permissions: ['inventory:read', 'procurement:read', 'procurement:write'],
    });
  }, 300_000);

  afterAll(async () => {
    await gateway?.close().catch(() => undefined);
    await procurementApp?.close().catch(() => undefined);
    await inventoryApp?.close().catch(() => undefined);
    await minio?.stop();
    await redis?.stop();
    await rabbit?.stop();
    await procurementDb?.stop();
    await inventoryDb?.stop();
  }, 120_000);

  it('creates an item through /v1/items and serves the list from its cache', async () => {
    const created = await http()
      .post('/v1/items')
      .set('authorization', `Bearer ${adminToken}`)
      .send({
        sku: 'E2E-RAW',
        type: 'RAW_MATERIAL',
        name: 'E2E raw material',
        unitCode: 'KG',
        minStockLevel: '2',
        imageKey: 'items/e2e-raw.png',
      })
      .expect(201);
    expect(created.body.item).toMatchObject({
      sku: 'E2E-RAW',
      version: 1,
      imageKey: 'items/e2e-raw.png',
    });
    expect(created.body.item.imageUrl).toEqual(expect.any(String));
    state.itemId = created.body.item.itemId as string;

    const first = await http()
      .get('/v1/items?search=E2E-RAW')
      .set('authorization', `Bearer ${adminToken}`);
    expect(first.status).toBe(200);
    const second = await http()
      .get('/v1/items?search=E2E-RAW')
      .set('authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(second.body).toEqual(first.body);
    expect(first.body.total).toBe(1);

    // A write clears the cache: the next read sees the edited name.
    await http()
      .patch(`/v1/items/${state.itemId}`)
      .set('authorization', `Bearer ${adminToken}`)
      .send({ name: 'E2E raw material (renamed)' })
      .expect(200);
    const after = await http()
      .get('/v1/items?search=E2E-RAW')
      .set('authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(after.body.items[0].name).toBe('E2E raw material (renamed)');
  });

  it('exposes item image fields and maps upload refusals', async () => {
    // This boot points at the real MinIO container: a valid image is stored
    // (201) and served only through its signed link, while bad bytes are
    // invalid_body (422).
    const validPngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
      'base64',
    );
    const uploaded = await http()
      .post('/v1/items/images')
      .set('authorization', `Bearer ${adminToken}`)
      .send({
        contentType: 'image/png',
        dataBase64: validPngBytes.toString('base64'),
      })
      .expect(201);
    expect(uploaded.body.imageKey).toMatch(/^items\/.+\.png$/);
    const signedUrl = new URL(uploaded.body.imageUrl as string);
    expect(signedUrl.origin).toBe(minio.endpoint);
    expect(signedUrl.searchParams.get('X-Amz-Signature')).not.toBeNull();
    const download = await fetch(uploaded.body.imageUrl as string);
    expect(download.status).toBe(200);
    expect(Buffer.from(await download.arrayBuffer()).equals(validPngBytes)).toBe(true);

    const invalid = await http()
      .post('/v1/items/images')
      .set('authorization', `Bearer ${adminToken}`)
      .send({
        contentType: 'image/png',
        dataBase64: Buffer.from('not an image').toString('base64'),
      });
    expect(invalid.status).toBe(422);
    expect(invalid.body.code).toBe('invalid_body');

    // The item create/update/list path carries imageKey and imageUrl.
    const attached = await http()
      .patch(`/v1/items/${state.itemId}`)
      .set('authorization', `Bearer ${adminToken}`)
      .send({ imageKey: 'items/e2e.png' })
      .expect(200);
    expect(attached.body.item).toMatchObject({ imageKey: 'items/e2e.png' });
    const attachedUrl = new URL(attached.body.item.imageUrl as string);
    expect(attachedUrl.origin).toBe(minio.endpoint);
    expect(attachedUrl.pathname).toBe('/bkdash-item-images/items/e2e.png');
    const listed = await http()
      .get('/v1/items?search=E2E-RAW')
      .set('authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(listed.body.items[0]).toMatchObject({ imageKey: 'items/e2e.png' });
    expect(new URL(listed.body.items[0].imageUrl as string).pathname).toBe(
      '/bkdash-item-images/items/e2e.png',
    );

    // Clearing the image is refused; the item keeps its image.
    const cleared = await http()
      .patch(`/v1/items/${state.itemId}`)
      .set('authorization', `Bearer ${adminToken}`)
      .send({ imageKey: null });
    expect(cleared.status).toBe(400);
    expect(cleared.body.code).toBe('body_validation');
    const kept = await http()
      .get('/v1/items?search=E2E-RAW')
      .set('authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(kept.body.items[0]).toMatchObject({ imageKey: 'items/e2e.png' });
  });

  it('refuses to update a legacy item that has no image until one is supplied', async () => {
    const inventoryPrisma = inventoryApp.get(InventoryPrisma);
    const legacy = await inventoryPrisma.item.create({
      data: {
        sku: 'E2E-LEGACY-NO-IMAGE',
        type: 'RAW_MATERIAL',
        name: 'Legacy item without image',
        unitCode: 'KG',
        allowNegative: true,
      },
    });

    const refused = await http()
      .patch(`/v1/items/${legacy.id}`)
      .set('authorization', `Bearer ${adminToken}`)
      .send({ name: 'Legacy item renamed' });
    expect(refused.status).toBe(422);
    expect(refused.body.code).toBe('image_required');

    const repaired = await http()
      .patch(`/v1/items/${legacy.id}`)
      .set('authorization', `Bearer ${adminToken}`)
      .send({ imageKey: 'items/e2e-legacy.png' })
      .expect(200);
    expect(repaired.body.item).toMatchObject({
      name: 'Legacy item without image',
      imageKey: 'items/e2e-legacy.png',
    });
  });

  it('manages categories with sizes and images, refusing deletion while referenced', async () => {
    const listed = await http()
      .get('/v1/categories')
      .set('authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(listed.body.total).toBe(4);
    const horizontal = (listed.body.categories as Array<Record<string, unknown>>).find(
      (category) => category.nameEn === 'Horizontal',
    );
    expect(horizontal?.sizes).toEqual([200, 250, 300, 500, 550, 650, 700, 750, 1000]);
    expect(horizontal?.itemType).toBe('FINISHED_GOOD');

    const validPngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
      'base64',
    );
    const uploaded = await http()
      .post('/v1/categories/images')
      .set('authorization', `Bearer ${adminToken}`)
      .send({
        contentType: 'image/png',
        dataBase64: validPngBytes.toString('base64'),
      })
      .expect(201);
    expect(uploaded.body.imageKey).toMatch(/^categories\/.+\.png$/);
    const categoryImageUrl = new URL(uploaded.body.imageUrl as string);
    expect(categoryImageUrl.origin).toBe(minio.endpoint);
    const download = await fetch(categoryImageUrl);
    expect(download.status).toBe(200);
    expect(Buffer.from(await download.arrayBuffer()).equals(validPngBytes)).toBe(true);

    const invalid = await http()
      .post('/v1/categories/images')
      .set('authorization', `Bearer ${adminToken}`)
      .send({
        contentType: 'image/png',
        dataBase64: Buffer.from('not an image').toString('base64'),
      });
    expect(invalid.status).toBe(422);
    expect(invalid.body.code).toBe('invalid_body');

    const created = await http()
      .post('/v1/categories')
      .set('authorization', `Bearer ${adminToken}`)
      .send({
        name: '\u0641\u0626\u0629 \u0627\u062e\u062a\u0628\u0627\u0631',
        nameEn: 'E2E category',
        itemType: 'RAW_MATERIAL',
        sortOrder: 99,
        sizes: [1000, 500, 500],
        imageKey: uploaded.body.imageKey,
      })
      .expect(201);
    expect(created.body.category).toMatchObject({
      nameEn: 'E2E category',
      itemType: 'RAW_MATERIAL',
      sizes: [500, 1000],
      imageKey: uploaded.body.imageKey,
    });
    expect(new URL(created.body.category.imageUrl as string).origin).toBe(minio.endpoint);
    const categoryId = created.body.category.categoryId as string;

    const updated = await http()
      .patch(`/v1/categories/${categoryId}`)
      .set('authorization', `Bearer ${adminToken}`)
      .send({ nameEn: 'E2E renamed', itemType: null, sizes: [2000], imageKey: null })
      .expect(200);
    expect(updated.body.category).toMatchObject({
      nameEn: 'E2E renamed',
      itemType: null,
      sizes: [2000],
      imageKey: null,
      imageUrl: null,
    });

    await http()
      .patch(`/v1/categories/${categoryId}`)
      .set('authorization', `Bearer ${staffToken}`)
      .send({ name: 'not allowed' })
      .expect(403);
    await http()
      .delete(`/v1/categories/${categoryId}`)
      .set('authorization', `Bearer ${staffToken}`)
      .expect(403);

    await http()
      .post('/v1/items')
      .set('authorization', `Bearer ${adminToken}`)
      .send({
        sku: 'E2E-CAT-REF',
        type: 'RAW_MATERIAL',
        name: 'Category referenced item',
        unitCode: 'KG',
        categoryId,
        imageKey: 'items/e2e-cat-ref.png',
      })
      .expect(201);
    const refused = await http()
      .delete(`/v1/categories/${categoryId}`)
      .set('authorization', `Bearer ${adminToken}`);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('category_in_use');

    const temporary = await http()
      .post('/v1/categories')
      .set('authorization', `Bearer ${adminToken}`)
      .send({ name: 'Temporary', sortOrder: 100 })
      .expect(201);
    const temporaryId = temporary.body.category.categoryId as string;
    const removed = await http()
      .delete(`/v1/categories/${temporaryId}`)
      .set('authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(removed.body).toEqual({ categoryId: temporaryId });
    const missing = await http()
      .delete(`/v1/categories/${temporaryId}`)
      .set('authorization', `Bearer ${adminToken}`);
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('not_found');
  });

  it('manages units with kinds and item-type availability', async () => {
    const listed = await http()
      .get('/v1/units')
      .set('authorization', `Bearer ${staffToken}`)
      .expect(200);
    expect(listed.body.units).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'KG', kind: 'WEIGHT', itemTypes: [] }),
      ]),
    );

    const created = await http()
      .post('/v1/units')
      .set('authorization', `Bearer ${adminToken}`)
      .send({
        code: 'bag',
        name: 'Bag',
        nameEn: 'Bag',
        kind: 'COUNT',
        itemTypes: ['RAW_MATERIAL'],
      })
      .expect(201);
    expect(created.body.unit).toMatchObject({
      code: 'BAG',
      name: 'Bag',
      nameEn: 'Bag',
      kind: 'COUNT',
      itemTypes: ['RAW_MATERIAL'],
    });

    const duplicate = await http()
      .post('/v1/units')
      .set('authorization', `Bearer ${adminToken}`)
      .send({ code: 'BAG', name: 'Bag again', kind: 'COUNT' });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.code).toBe('duplicate_code');

    const updated = await http()
      .patch('/v1/units/BAG')
      .set('authorization', `Bearer ${adminToken}`)
      .send({ nameEn: null, kind: 'WEIGHT', itemTypes: ['FINISHED_GOOD'] })
      .expect(200);
    expect(updated.body.unit).toMatchObject({
      code: 'BAG',
      nameEn: null,
      kind: 'WEIGHT',
      itemTypes: ['FINISHED_GOOD'],
    });

    await http()
      .post('/v1/units')
      .set('authorization', `Bearer ${staffToken}`)
      .send({ code: 'NOPE', name: 'No', kind: 'COUNT' })
      .expect(403);

    const missing = await http()
      .patch('/v1/units/NOPE')
      .set('authorization', `Bearer ${adminToken}`)
      .send({ name: 'No unit' });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('not_found');
  });

  it('refuses a write without the permission and a duplicate SKU with 409', async () => {
    await http()
      .post('/v1/items')
      .set('authorization', `Bearer ${staffToken}`)
      .send({
        sku: 'E2E-RAW-2',
        type: 'RAW_MATERIAL',
        name: 'x',
        unitCode: 'KG',
        imageKey: 'items/e2e-raw-2.png',
      })
      .expect(403);

    const missingImage = await http()
      .post('/v1/items')
      .set('authorization', `Bearer ${adminToken}`)
      .send({
        sku: 'E2E-NO-IMAGE',
        type: 'RAW_MATERIAL',
        name: 'No image',
        unitCode: 'KG',
      });
    expect(missingImage.status).toBe(400);
    expect(missingImage.body.code).toBe('body_validation');

    const duplicate = await http()
      .post('/v1/items')
      .set('authorization', `Bearer ${adminToken}`)
      .send({
        sku: 'E2E-RAW',
        type: 'RAW_MATERIAL',
        name: 'duplicate',
        unitCode: 'KG',
        imageKey: 'items/e2e-raw-dup.png',
      });
    expect(duplicate.status).toBe(409);
  });

  it('creates a supplier and confirms a purchase invoice through /v1', async () => {
    const supplier = await http()
      .post('/v1/suppliers')
      .set('authorization', `Bearer ${staffToken}`)
      .send({ code: 'E2E-SUP', name: 'E2E supplier', paymentTermsDays: 30 })
      .expect(201);
    state.supplierId = supplier.body.supplier.supplierId as string;

    const invoice = await http()
      .post('/v1/purchase-invoices')
      .set('authorization', `Bearer ${staffToken}`)
      .send({
        supplierId: state.supplierId,
        supplierInvoiceNo: 'E2E-INV-1',
        invoiceDate: '2026-04-01',
        dueDate: '2026-05-01',
        currency: 'USD',
        fxRate: '15000',
        lines: [{ itemId: state.itemId, quantity: '10', unitPrice: '100' }],
      })
      .expect(201);
    state.invoiceId = invoice.body.invoice.invoiceId as string;
    expect(invoice.body.invoice.total).toBe('1000');
    expect(invoice.body.invoice.totalBase).toBe('15000000');
    // (1000 USD / 10 kg) x 15,000 SYP.
    expect(invoice.body.invoice.lines[0].unitCostBase).toBe('1500000');

    const confirmed = await http()
      .post(`/v1/purchase-invoices/${state.invoiceId}/confirm`)
      .set('authorization', `Bearer ${staffToken}`)
      .send({})
      .expect(200);
    expect(confirmed.body.invoice.status).toBe('CONFIRMED');
    expect(confirmed.body.invoice.inventoryStatus).toBe('PENDING');

    const second = await http()
      .post(`/v1/purchase-invoices/${state.invoiceId}/confirm`)
      .set('authorization', `Bearer ${staffToken}`)
      .send({})
      .expect(409);
    expect(second.body).toMatchObject({ code: 'not_draft' });
  });

  it('reads the balance and the average through /v1/stock/balances', async () => {
    const body = await waitForBalance(adminToken);
    expect(body.costsVisible).toBe(true);
    expect(body.balances[0]).toMatchObject({
      itemId: state.itemId,
      onHand: '10',
      available: '10',
      avgCostBase: '1500000',
      valueBase: '15000000',
    });

    // The answer inventory publishes travels back to procurement (M2.8), so
    // APPLIED can land a beat after the movement itself.
    const deadline = Date.now() + 20_000;
    for (;;) {
      const invoices = await http()
        .get(`/v1/purchase-invoices/${state.invoiceId}`)
        .set('authorization', `Bearer ${staffToken}`)
        .expect(200);
      if (invoices.body.invoice.inventoryStatus === 'APPLIED') break;
      if (Date.now() > deadline) {
        throw new Error(`invoice stayed ${invoices.body.invoice.inventoryStatus as string}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  });

  it('hides the cost fields from a STAFF token without costs:read', async () => {
    const body = await waitForBalance(staffToken);
    expect(body.costsVisible).toBe(false);
    const row = body.balances[0] as Record<string, unknown>;
    expect(row.onHand).toBe('10');
    expect(row.avgCostBase).toBeUndefined();
    expect(row.valueBase).toBeUndefined();
  });

  it('records a supplier payment and shows it in the list', async () => {
    const payment = await http()
      .post('/v1/supplier-payments')
      .set('authorization', `Bearer ${adminToken}`)
      .set('idempotency-key', 'e2e-payment-1')
      .send({
        supplierId: state.supplierId,
        paymentDate: '2026-04-10',
        tenderCurrency: 'SYP',
        tenderAmount: '7500000',
        fxRate: '1',
        settleCurrency: 'USD',
        settleAmount: '500',
        method: 'BANK_TRANSFER',
      });
    expect(payment.status).toBe(201);
    expect(payment.body.payment).toMatchObject({
      settleAmount: '500',
      unallocated: '0',
      status: 'CONFIRMED',
    });

    const list = await http()
      .get(`/v1/supplier-payments?supplierId=${state.supplierId}`)
      .set('authorization', `Bearer ${staffToken}`)
      .expect(200);
    expect(list.body.total).toBe(1);

    const invoice = await http()
      .get(`/v1/purchase-invoices/${state.invoiceId}`)
      .set('authorization', `Bearer ${staffToken}`)
      .expect(200);
    expect(invoice.body.invoice.paidAmount).toBe('500');
    expect(invoice.body.invoice.paymentStatus).toBe('PARTIAL');
  });
});
