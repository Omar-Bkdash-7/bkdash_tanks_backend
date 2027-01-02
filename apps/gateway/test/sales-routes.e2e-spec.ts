import { spawnSync } from 'node:child_process';
import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SignJWT } from 'jose';
import amqp from 'amqplib';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ALL_PERMISSIONS,
  AllExceptionsFilter,
  createLogger,
  type AppConfig,
} from '@bkdash/common';
import {
  INVENTORY_MOVEMENTS_REJECTED_EVENT,
  makeEventEnvelope,
} from '@bkdash/contracts';
import { EventPublisher } from '@bkdash/messaging';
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
// against the real inventory and sales services (the M2.11 pattern).
import { AppModule as GatewayModule } from '../src/app.module.js';
import { loadGatewayAuthConfig } from '../src/auth/gateway-auth.config.js';
import { loadGatewayRuntimeConfig } from '../src/gateway-runtime.config.js';
import { configureGatewayApp } from '../src/gateway.setup.js';
import { AppModule as InventoryModule } from '../../inventory/src/app.module.js';
import { PrismaService as InventoryPrisma } from '../../inventory/src/prisma/prisma.service.js';
import { AppModule as SalesModule } from '../../sales/src/app.module.js';
import { PrismaService as SalesPrisma } from '../../sales/src/prisma/prisma.service.js';

const KID = 'e2e-key-1';
const ISSUER = 'bkdash-auth';
const ADMIN_SUB = '0190f0aa-0000-7000-8000-0000000000ad';
const STAFF_SUB = '0190f0aa-0000-7000-8000-0000000000af';
const READER_SUB = '0190f0aa-0000-7000-8000-0000000000ae';
const SID = '0190f0aa-0000-7000-8000-0000000000c1';
const PICKUP_DATE = '2026-12-15';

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
 * M4.11's staff surface over real HTTP (docs/tasks/m4.md): a price list prices
 * an item, a customer gets that list, a staff order is created and confirmed,
 * and an invoice is written from it and confirmed with an Idempotency-Key.
 *
 * The cost rule is the point of the last test: sales nulls `cogsBase` and every
 * line's `unitCostBase` for a caller without `costs:read`, and the same
 * documents carry them for one who has it (ADR-025's pattern — the service that
 * owns the numbers shapes the answer, the gateway only forwards the claims).
 *
 * The `/me/*` customer slice is exercised at the end: the profile with and
 * without a linked customer, the paginated order page (which must NOT carry the
 * RPC `ok`), and the customer's own cancellation — including its
 * `Idempotency-Key` contract and the `header_validation` refusal.
 */
describe('gateway sales routes (e2e)', () => {
  let inventoryDb: StartedPostgres;
  let salesDb: StartedPostgres;
  let rabbit: StartedRabbitMq;
  let redis: StartedRedis;
  let inventoryApp: INestApplication;
  let salesApp: INestApplication;
  let gateway: INestApplication<App>;
  let signingKey: ReturnType<typeof createPrivateKey>;
  let adminToken: string;
  let staffToken: string;
  let readerToken: string;
  let noSalesToken: string;
  let overrideToken: string;
  let meToken: string;
  const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

  const state: {
    itemId: string;
    priceListId: string;
    customerId: string;
    orderId: string;
    invoiceId: string;
    returnId: string;
    meCustomerId: string;
    mePriceListId: string;
  } = {
    itemId: '',
    priceListId: '',
    customerId: '',
    orderId: '',
    invoiceId: '',
    returnId: '',
    meCustomerId: '',
    mePriceListId: '',
  };

  const http = () => request(gateway.getHttpServer());

  const mint = async (claims: {
    sub: string;
    role: 'ADMIN' | 'STAFF' | 'CUSTOMER';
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

  function migrate(app: 'inventory' | 'sales', url: string): void {
    const result = spawnSync(
      process.execPath,
      ['scripts/prisma-loop.mjs', 'migrate-deploy', app],
      {
        cwd: repoRoot,
        env: { ...process.env, [`${app.toUpperCase()}_DATABASE_URL`]: url },
        encoding: 'utf8',
      },
    );
    if (result.status !== 0) {
      throw new Error(
        `prisma-loop ${app} failed:\n${result.stdout}\n${result.stderr}`,
      );
    }
  }

  async function until<T>(
    what: string,
    read: () => Promise<T | null>,
    timeoutMs = 30_000,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await read();
      if (value !== null) return value;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  beforeAll(async () => {
    configureMoney({
      base: { code: 'SYP', decimals: 0 },
      secondary: { code: 'USD', decimals: 2 },
    });
    inventoryDb = await startPostgres();
    salesDb = await startPostgres();
    rabbit = await startRabbitMq();
    redis = await startRedis();
    migrate('inventory', inventoryDb.url);
    migrate('sales', salesDb.url);

    const logger = createLogger({ level: 'silent' });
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

    const inventoryPrisma = inventoryApp.get(InventoryPrisma);
    await inventoryPrisma.unit.create({
      data: { code: 'CARTON', name: 'Carton', kind: 'COUNT' },
    });
    const item = await inventoryPrisma.item.create({
      data: {
        sku: 'E2E-SELL',
        type: 'FINISHED_GOOD',
        name: 'E2E sold item',
        unitCode: 'CARTON',
        allowNegative: false,
      },
    });
    state.itemId = item.id;
    await inventoryPrisma.stockBalance.create({
      data: {
        itemId: item.id,
        onHand: '20',
        avgCostBase: '8000',
        valueBase: '160000',
      },
    });

    salesApp = (
      await Test.createTestingModule({
        imports: [
          SalesModule.forRoot({
            config,
            logger,
            prismaUrl: salesDb.url,
            rabbitUrl: rabbit.url,
          }),
        ],
      }).compile()
    ).createNestApplication();
    await salesApp.init();

    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });
    signingKey = createPrivateKey(
      privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    );
    const auth = loadGatewayAuthConfig({
      GATEWAY_JWT_PUBLIC_KEY: publicKey
        .export({ type: 'spki', format: 'pem' })
        .toString(),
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

    adminToken = await mint({
      sub: ADMIN_SUB,
      role: 'ADMIN',
      permissions: [...ALL_PERMISSIONS],
    });
    staffToken = await mint({
      sub: STAFF_SUB,
      role: 'STAFF',
      permissions: ['sales:read', 'sales:write', 'inventory:read'],
    });
    readerToken = await mint({
      sub: READER_SUB,
      role: 'STAFF',
      permissions: ['sales:read'],
    });
    noSalesToken = await mint({
      sub: '0190f0aa-0000-7000-8000-0000000000ab',
      role: 'STAFF',
      permissions: ['costs:read'],
    });
    overrideToken = await mint({
      sub: '0190f0aa-0000-7000-8000-0000000000ac',
      role: 'STAFF',
      permissions: [
        'sales:read',
        'sales:write',
        'sales:override-price',
        'sales:override-credit',
      ],
    });
    // A customer account: signed in, holds no staff permission at all.
    meToken = await mint({
      sub: '0190f0aa-0000-7000-8000-0000000000d2',
      role: 'CUSTOMER',
      permissions: [],
    });
  }, 300_000);

  afterAll(async () => {
    await gateway?.close().catch(() => undefined);
    await salesApp?.close().catch(() => undefined);
    await inventoryApp?.close().catch(() => undefined);
    await redis?.stop();
    await rabbit?.stop();
    await salesDb?.stop();
    await inventoryDb?.stop();
  }, 120_000);

  it('documents every sales route in the OpenAPI schema', async () => {
    const schema = await http().get('/docs-json').expect(200);
    const paths = schema.body.paths as Record<string, unknown>;
    for (const route of [
      '/v1/customers',
      '/v1/customers/{customerId}',
      '/v1/customers/{customerId}/statement',
      '/v1/price-lists',
      '/v1/price-lists/{priceListId}/items',
      '/v1/orders',
      '/v1/orders/{orderId}/confirm',
      '/v1/invoices',
      '/v1/invoices/{invoiceId}/confirm',
      '/v1/payments',
      '/v1/returns',
      '/v1/returns/{returnId}',
      '/v1/returns/{returnId}/retry',
    ]) {
      expect(paths[route], route).toBeDefined();
    }
    // Each group carries its own tag, so /docs groups the surface by domain.
    const tagOf = (route: string): string[] => {
      const item = paths[route] as Record<string, { tags?: string[] }>;
      return Object.values(item).flatMap((operation) => operation.tags ?? []);
    };
    for (const [route, tag] of [
      ['/v1/customers', 'customers'],
      ['/v1/price-lists', 'price-lists'],
      ['/v1/orders', 'orders'],
      ['/v1/invoices', 'invoices'],
      ['/v1/payments', 'payments'],
      ['/v1/returns', 'returns'],
    ] as const) {
      expect(tagOf(route), route).toContain(tag);
    }
  });

  it('refuses a write without sales:write', async () => {
    const response = await http()
      .post('/v1/orders')
      .set('authorization', `Bearer ${readerToken}`)
      .send({
        customerId: '018f0000-0000-7cc2-9d3e-0000000000c1',
        currency: 'SYP',
        deliveryMethod: 'PICKUP',
        lines: [{ itemId: state.itemId, quantity: '1' }],
      });
    expect(response.status).toBe(403);
  });

  it('prices a customer from their list and takes an order through to an invoice', async () => {
    const list = await http()
      .post('/v1/price-lists')
      .set('authorization', `Bearer ${staffToken}`)
      .send({
        code: 'E2E-WHOLESALE',
        name: 'E2E wholesale',
        items: [
          {
            itemId: state.itemId,
            currency: 'SYP',
            minQty: '1',
            unitPrice: '12000',
          },
        ],
      })
      .expect(201);
    state.priceListId = list.body.priceList.priceListId as string;
    expect(list.body.priceList.items[0]).toMatchObject({
      itemId: state.itemId,
      unitPrice: '12000',
      currency: 'SYP',
    });

    const customer = await http()
      .post('/v1/customers')
      .set('authorization', `Bearer ${staffToken}`)
      .send({
        code: 'E2E-C-1',
        type: 'WHOLESALE',
        name: 'E2E customer',
        priceListId: state.priceListId,
        paymentTermsDays: 30,
      })
      .expect(201);
    state.customerId = customer.body.customer.customerId as string;
    expect(customer.body.customer).toMatchObject({
      status: 'ACTIVE',
      priceListId: state.priceListId,
    });

    // The order is priced from the customer's list, not from the caller.
    const order = await http()
      .post('/v1/orders')
      .set('authorization', `Bearer ${staffToken}`)
      .send({
        customerId: state.customerId,
        currency: 'SYP',
        deliveryMethod: 'PICKUP',
        lines: [{ itemId: state.itemId, quantity: '6' }],
      })
      .expect(201);
    state.orderId = order.body.order.orderId as string;
    expect(order.body.order).toMatchObject({
      status: 'DRAFT',
      source: 'STAFF',
      subtotal: '72000',
      total: '72000',
    });
    expect(order.body.order.lines[0]).toMatchObject({
      itemId: state.itemId,
      quantity: '6',
      unitPrice: '12000',
      lineTotal: '72000',
    });

    // Staff sees it in the list, filtered by the customer.
    const listed = await http()
      .get(`/v1/orders?customerId=${state.customerId}`)
      .set('authorization', `Bearer ${readerToken}`)
      .expect(200);
    expect(listed.body.total).toBe(1);
    expect(listed.body.orders[0].orderNo).toBe(order.body.order.orderNo);

    const confirmed = await http()
      .post(`/v1/orders/${state.orderId}/confirm`)
      .set('authorization', `Bearer ${staffToken}`)
      .expect(200);
    expect(confirmed.body.order.status).toBe('CONFIRMED');

    const invoice = await http()
      .post('/v1/invoices')
      .set('authorization', `Bearer ${staffToken}`)
      .send({ orderId: state.orderId })
      .expect(201);
    state.invoiceId = invoice.body.invoice.invoiceId as string;
    expect(invoice.body.invoice).toMatchObject({
      status: 'DRAFT',
      subtotal: '72000',
      total: '72000',
    });

    // A state transition needs its key: without one the request never leaves.
    const keyless = await http()
      .post(`/v1/invoices/${state.invoiceId}/confirm`)
      .set('authorization', `Bearer ${staffToken}`)
      .send({});
    expect(keyless.status).toBe(400);

    const submitted = await http()
      .post(`/v1/invoices/${state.invoiceId}/confirm`)
      .set('authorization', `Bearer ${staffToken}`)
      .set('idempotency-key', 'e2e-invoice-confirm-1')
      .send({})
      .expect(200);
    expect(submitted.body.invoice.status).toBe('CONFIRMING');

    // The same key replays the same answer instead of confirming twice.
    const replay = await http()
      .post(`/v1/invoices/${state.invoiceId}/confirm`)
      .set('authorization', `Bearer ${staffToken}`)
      .set('idempotency-key', 'e2e-invoice-confirm-1')
      .send({})
      .expect(200);
    expect(replay.body.invoice.invoiceId).toBe(state.invoiceId);

    // Inventory answers the saga; the invoice ends CONFIRMED with its costs.
    const applied = await until('the invoice to be confirmed', async () => {
      const read = await http()
        .get(`/v1/invoices/${state.invoiceId}`)
        .set('authorization', `Bearer ${adminToken}`);
      const invoice = read.body.invoice as { status: string; cogsBase: string | null };
      return invoice.status === 'CONFIRMED' ? invoice : null;
    }, 40_000);
    expect(applied.cogsBase).toBe('48000');

    // The statement is the ledger of that invoice: one debt, 72,000 SYP.
    const statement = await http()
      .get(`/v1/customers/${state.customerId}/statement?currency=SYP`)
      .set('authorization', `Bearer ${readerToken}`)
      .expect(200);
    expect(statement.body).toMatchObject({
      currency: 'SYP',
      openingBalance: '0',
      closingBalance: '72000',
    });
    expect(statement.body.entries[0]).toMatchObject({
      entryType: 'INVOICE',
      amount: '72000',
    });

    const csv = await http()
      .get(
        `/v1/customers/${state.customerId}/statement?currency=SYP&format=CSV`,
      )
      .set('authorization', `Bearer ${readerToken}`)
      .expect(200);
    expect(csv.body.csv).toContain('businessDate,entryType');
    expect(csv.body.csv).toContain('INVOICE');
  });

  it('hides the cost fields without costs:read', async () => {
    const hidden = await http()
      .get(`/v1/invoices/${state.invoiceId}`)
      .set('authorization', `Bearer ${readerToken}`)
      .expect(200);
    expect(hidden.body.invoice.cogsBase).toBeNull();
    expect(hidden.body.invoice.lines[0].unitCostBase).toBeNull();
    // The prices are not costs: the money the customer sees stays.
    expect(hidden.body.invoice.lines[0].unitPrice).toBe('12000');

    const list = await http()
      .get(`/v1/invoices?customerId=${state.customerId}`)
      .set('authorization', `Bearer ${readerToken}`)
      .expect(200);
    expect(list.body.invoices[0].cogsBase).toBeNull();
    expect(list.body.invoices[0].lines[0].unitCostBase).toBeNull();

    const visible = await http()
      .get(`/v1/invoices/${state.invoiceId}`)
      .set('authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(visible.body.invoice.cogsBase).toBe('48000');
    expect(visible.body.invoice.lines[0].unitCostBase).toBe('8000');
  });

  it('lists and reads a return for the retry screen', async () => {
    const invoice = await http()
      .get(`/v1/invoices/${state.invoiceId}`)
      .set('authorization', `Bearer ${adminToken}`)
      .expect(200);
    const invoiceLineId = invoice.body.invoice.lines[0].lineId as string;
    const businessDate = invoice.body.invoice.businessDate as string;

    const created = await http()
      .post('/v1/returns')
      .set('authorization', `Bearer ${staffToken}`)
      .set('idempotency-key', 'e2e-return-1')
      .send({
        invoiceId: state.invoiceId,
        reason: 'two cartons came back damaged',
        returnDate: businessDate,
        lines: [{ invoiceLineId, quantity: '2', condition: 'RESTOCK' }],
      })
      .expect(201);
    state.returnId = created.body.salesReturn.returnId as string;
    expect(created.body.salesReturn).toMatchObject({
      status: 'CONFIRMED',
      inventoryStatus: 'PENDING',
      invoiceId: state.invoiceId,
      customerId: state.customerId,
      total: '24000',
    });
    expect(created.body.salesReturn.lines[0]).toMatchObject({
      invoiceLineId,
      quantity: '2',
      condition: 'RESTOCK',
    });

    // GET /:id is how the screen follows the answer; the goods really went back.
    const applied = await until('the restock to be applied', async () => {
      const read = await http()
        .get(`/v1/returns/${state.returnId}`)
        .set('authorization', `Bearer ${readerToken}`);
      const salesReturn = read.body.salesReturn as { inventoryStatus: string };
      return salesReturn.inventoryStatus === 'APPLIED' ? salesReturn : null;
    }, 30_000);
    expect(applied).toMatchObject({ status: 'CONFIRMED', inventoryStatus: 'APPLIED' });

    const listed = await http()
      .get(`/v1/returns?invoiceId=${state.invoiceId}`)
      .set('authorization', `Bearer ${readerToken}`)
      .expect(200);
    expect(listed.body.total).toBe(1);
    expect(listed.body.returns[0]).toMatchObject({
      returnId: state.returnId,
      returnNo: created.body.salesReturn.returnNo,
      inventoryStatus: 'APPLIED',
    });

    const filtered = await http()
      .get('/v1/returns?status=CONFIRMED&inventoryStatus=APPLIED')
      .set('authorization', `Bearer ${readerToken}`)
      .expect(200);
    expect(
      (filtered.body.returns as Array<{ returnId: string }>).map((row) => row.returnId),
    ).toContain(state.returnId);

    // The filters are the contract's, not the caller's: an unknown state is a
    // 400, a bad uuid is one too, and a missing return is a 404. DRAFT and
    // CANCELLED are legal filter values (the contract has them) that no return
    // is ever written with, so they answer an empty page rather than an error.
    expect(
      (await http().get('/v1/returns?status=NOPE').set('authorization', `Bearer ${readerToken}`))
        .status,
    ).toBe(400);
    const drafts = await http()
      .get(`/v1/returns?invoiceId=${state.invoiceId}&status=DRAFT`)
      .set('authorization', `Bearer ${readerToken}`)
      .expect(200);
    expect(drafts.body.total).toBe(0);
    expect(
      (
        await http()
          .get('/v1/returns/018f0000-0000-7cc2-9d3e-0000000000ff')
          .set('authorization', `Bearer ${readerToken}`)
      ).status,
    ).toBe(404);
    expect(
      (await http().get('/v1/returns/not-a-uuid').set('authorization', `Bearer ${readerToken}`))
        .status,
    ).toBe(400);

    // sales:read is what opens them, on both routes.
    expect(
      (await http().get('/v1/returns').set('authorization', `Bearer ${noSalesToken}`)).status,
    ).toBe(403);
    expect(
      (
        await http()
          .get(`/v1/returns/${state.returnId}`)
          .set('authorization', `Bearer ${noSalesToken}`)
      ).status,
    ).toBe(403);
  });

  it('shows the return inventory refused, and the retry clears it', async () => {
    // Inventory's refusal, on the real exchange and through the real consumer:
    // the same `inventory.movements-rejected.v1` the service publishes when the
    // goods cannot go back. Sales keeps the credit and marks the restock FAILED.
    const connection = await amqp.connect(rabbit.url);
    const channel = await connection.createConfirmChannel();
    try {
      const publisher = new EventPublisher({ channel });
      await publisher.publish(
        makeEventEnvelope({
          type: INVENTORY_MOVEMENTS_REJECTED_EVENT,
          version: 1,
          producer: 'inventory',
          occurredAt: new Date().toISOString(),
          correlationId: 'e2e-return-rejection-1',
          actor: {},
          data: {
            sourceType: 'SALES_RETURN',
            sourceId: state.returnId,
            reasons: [{ itemId: state.itemId, requested: '2', available: '0' }],
          },
        }),
      );
      await publisher.flush();
    } finally {
      await channel.close();
      await connection.close();
    }

    const failed = await until('the return to be marked FAILED', async () => {
      const read = await http()
        .get(`/v1/returns/${state.returnId}`)
        .set('authorization', `Bearer ${readerToken}`);
      const salesReturn = read.body.salesReturn as { inventoryStatus: string };
      return salesReturn.inventoryStatus === 'FAILED' ? salesReturn : null;
    }, 30_000);
    expect(failed).toMatchObject({ status: 'CONFIRMED', inventoryStatus: 'FAILED' });

    // The screen's own query: what is failing, so it can offer the retry.
    const failedList = await http()
      .get('/v1/returns?inventoryStatus=FAILED')
      .set('authorization', `Bearer ${readerToken}`)
      .expect(200);
    expect(
      (failedList.body.returns as Array<{ returnId: string }>).map((row) => row.returnId),
    ).toContain(state.returnId);

    const retried = await http()
      .post(`/v1/returns/${state.returnId}/retry`)
      .set('authorization', `Bearer ${staffToken}`)
      .expect(200);
    expect(retried.body.salesReturn.inventoryStatus).toBe('PENDING');

    // The replay finds the movements the first attempt wrote and answers from
    // the ledger, so the screen ends in APPLIED without moving the goods twice.
    const answered = await until('the retry to be answered', async () => {
      const read = await http()
        .get(`/v1/returns/${state.returnId}`)
        .set('authorization', `Bearer ${readerToken}`);
      const salesReturn = read.body.salesReturn as { inventoryStatus: string };
      return salesReturn.inventoryStatus === 'APPLIED' ? salesReturn : null;
    }, 30_000);
    expect(answered.inventoryStatus).toBe('APPLIED');
  });

  it('keeps a manual price and the credit override behind their own claims', async () => {
    // `sales:write` creates documents; it does not price them by hand.
    const manualLine = {
      itemId: state.itemId,
      quantity: '1',
      unitPrice: '9999',
    };
    const orderBody = {
      customerId: state.customerId,
      currency: 'SYP',
      deliveryMethod: 'PICKUP',
      lines: [manualLine],
    };

    const refusedOrder = await http()
      .post('/v1/orders')
      .set('authorization', `Bearer ${staffToken}`)
      .send(orderBody);
    expect(refusedOrder.status).toBe(403);
    expect(JSON.stringify(refusedOrder.body)).toContain('sales:override-price');

    const pricedOrder = await http()
      .post('/v1/orders')
      .set('authorization', `Bearer ${overrideToken}`)
      .send(orderBody)
      .expect(201);
    expect(pricedOrder.body.order.lines[0]).toMatchObject({ unitPrice: '9999' });

    // The same rule on a direct invoice, where the line is the document's.
    const invoiceBody = {
      customerId: state.customerId,
      currency: 'SYP',
      deliveryMethod: 'PICKUP',
      lines: [manualLine],
    };
    const refusedInvoice = await http()
      .post('/v1/invoices')
      .set('authorization', `Bearer ${staffToken}`)
      .send(invoiceBody);
    expect(refusedInvoice.status).toBe(403);
    expect(JSON.stringify(refusedInvoice.body)).toContain('sales:override-price');

    const pricedInvoice = await http()
      .post('/v1/invoices')
      .set('authorization', `Bearer ${overrideToken}`)
      .send(invoiceBody)
      .expect(201);
    expect(pricedInvoice.body.invoice.lines[0]).toMatchObject({ unitPrice: '9999' });
    const invoiceId = pricedInvoice.body.invoice.invoiceId as string;

    // And the credit override: a flag only `sales:override-credit` may raise.
    const refusedConfirm = await http()
      .post(`/v1/invoices/${invoiceId}/confirm`)
      .set('authorization', `Bearer ${staffToken}`)
      .set('idempotency-key', 'e2e-override-credit-1')
      .send({ overrideCredit: true });
    expect(refusedConfirm.status).toBe(403);
    expect(JSON.stringify(refusedConfirm.body)).toContain('sales:override-credit');

    const acceptedConfirm = await http()
      .post(`/v1/invoices/${invoiceId}/confirm`)
      .set('authorization', `Bearer ${overrideToken}`)
      .set('idempotency-key', 'e2e-override-credit-1')
      .send({ overrideCredit: true })
      .expect(200);
    expect(acceptedConfirm.body.invoice.status).toBe('CONFIRMING');

    // The claim is asked for by the BODY, so an ordinary write still passes
    // without it: no confirmation that overrides nothing is refused.
    const plain = await http()
      .post('/v1/invoices')
      .set('authorization', `Bearer ${staffToken}`)
      .send({
        customerId: state.customerId,
        currency: 'SYP',
        deliveryMethod: 'PICKUP',
        lines: [{ itemId: state.itemId, quantity: '1' }],
      })
      .expect(201);
    const plainConfirm = await http()
      .post(`/v1/invoices/${plain.body.invoice.invoiceId}/confirm`)
      .set('authorization', `Bearer ${staffToken}`)
      .set('idempotency-key', 'e2e-plain-confirm-1')
      .send({});
    // 200, or inventory's account of the stock: what matters is that the
    // gateway itself did not refuse a write the caller may perform.
    expect(plainConfirm.status).not.toBe(403);
  });

  it('serves a customer only their own catalog, orders and statement', async () => {
    // A second account, with its own list: the same SKU at another price.
    const meList = await http()
      .post('/v1/price-lists')
      .set('authorization', `Bearer ${staffToken}`)
      .send({
        code: 'E2E-ME',
        name: 'E2E customer app',
        items: [
          {
            itemId: state.itemId,
            currency: 'SYP',
            minQty: '1',
            unitPrice: '15000',
          },
        ],
      })
      .expect(201);
    const meCustomer = await http()
      .post('/v1/customers')
      .set('authorization', `Bearer ${staffToken}`)
      .send({
        code: 'E2E-C-ME',
        type: 'RETAIL',
        name: 'E2E app customer',
        userId: '0190f0aa-0000-7000-8000-0000000000d2',
        priceListId: meList.body.priceList.priceListId,
      })
      .expect(201);
    const meCustomerId = meCustomer.body.customer.customerId as string;
    state.meCustomerId = meCustomerId;
    state.mePriceListId = meList.body.priceList.priceListId as string;

    // The catalog is their list, joined with inventory's balance (ADR-057).
    const catalog = await http()
      .get('/v1/me/catalog')
      .set('authorization', `Bearer ${meToken}`)
      .expect(200);
    expect(catalog.body.customerId).toBe(meCustomerId);
    expect(catalog.body.priceListCode).toBe('E2E-ME');
    expect(catalog.body.items).toHaveLength(1);
    expect(catalog.body.items[0]).toMatchObject({
      itemId: state.itemId,
      currency: 'SYP',
      unitPrice: '15000',
      tiers: [{ minQty: '1', unitPrice: '15000' }],
      imageKey: null,
      imageUrl: null,
    });
    expect(catalog.body.items[0].availability).not.toBeNull();
    expect(
      Number(catalog.body.items[0].availability.available),
    ).toBeGreaterThan(0);

    // ... and the staff list still prices the same today's customer at 12,000.
    const staffList = await http()
      .get(`/v1/price-lists/${state.priceListId}`)
      .set('authorization', `Bearer ${staffToken}`)
      .expect(200);
    expect(staffList.body.priceList.items[0].unitPrice).toBe('12000');

    // An order placed in the app: REQUESTED, CUSTOMER_APP, priced by the list.
    const placed = await http()
      .post('/v1/me/orders')
      .set('authorization', `Bearer ${meToken}`)
      .send({
        currency: 'SYP',
        deliveryMethod: 'PICKUP',
        requestedDeliveryDate: PICKUP_DATE,
        lines: [{ itemId: state.itemId, quantity: '2' }],
      })
      .expect(201);
    expect(placed.body.order).toMatchObject({
      customerId: meCustomerId,
      source: 'CUSTOMER_APP',
      status: 'REQUESTED',
      total: '30000',
    });
    const meOrderId = placed.body.order.orderId as string;

    // Staff see what the app asked for.
    const forStaff = await http()
      .get(`/v1/orders?customerId=${meCustomerId}`)
      .set('authorization', `Bearer ${readerToken}`)
      .expect(200);
    expect(forStaff.body.total).toBe(1);
    expect(forStaff.body.orders[0]).toMatchObject({
      orderId: meOrderId,
      source: 'CUSTOMER_APP',
      status: 'REQUESTED',
    });
    // The staff list body is the page alone: the RPC's `ok` stays in the
    // service, because the published model has no such field.
    expect(Object.keys(forStaff.body).sort()).toEqual([
      'limit',
      'offset',
      'orders',
      'total',
    ]);

    // Their list is theirs only.
    const mine = await http()
      .get('/v1/me/orders')
      .set('authorization', `Bearer ${meToken}`)
      .expect(200);
    expect(mine.body.total).toBe(1);
    expect(
      (mine.body.orders as Array<{ orderId: string; customerId: string }>).map(
        (order) => [order.orderId, order.customerId],
      ),
    ).toEqual([[meOrderId, meCustomerId]]);

    const own = await http()
      .get(`/v1/me/orders/${meOrderId}`)
      .set('authorization', `Bearer ${meToken}`)
      .expect(200);
    expect(own.body.order.orderId).toBe(meOrderId);

    // Another customer's order id is NOT FOUND — never forbidden, never theirs.
    const foreign = await http()
      .get(`/v1/me/orders/${state.orderId}`)
      .set('authorization', `Bearer ${meToken}`);
    expect(foreign.status).toBe(404);

    // The statement is theirs: a new account owes nothing, and the staff
    // customer's 72,000 debt is nowhere in it.
    const statement = await http()
      .get('/v1/me/statement?currency=SYP')
      .set('authorization', `Bearer ${meToken}`)
      .expect(200);
    expect(statement.body).toMatchObject({
      customerId: meCustomerId,
      currency: 'SYP',
      openingBalance: '0',
      closingBalance: '0',
    });
    expect(statement.body.entries).toEqual([]);

    // A manual price is not a customer's decision.
    const priced = await http()
      .post('/v1/me/orders')
      .set('authorization', `Bearer ${meToken}`)
      .send({
        currency: 'SYP',
        deliveryMethod: 'PICKUP',
        requestedDeliveryDate: PICKUP_DATE,
        lines: [{ itemId: state.itemId, quantity: '1', unitPrice: '1' }],
      });
    expect(priced.status).toBe(403);

    // Nor are the rate, the day, the discount, the tax, the delivery fee or
    // the staff note: the server owns them, and a customer sending one is told
    // which field it was instead of having it silently dropped (P0.5).
    for (const field of [
      'fxRate',
      'conversionRate',
      'orderDate',
      'discountAmount',
      'taxAmount',
      'deliveryFee',
      'internalNote',
    ]) {
      const refused = await http()
        .post('/v1/me/orders')
        .set('authorization', `Bearer ${meToken}`)
        .send({
          currency: 'SYP',
          deliveryMethod: 'PICKUP',
          requestedDeliveryDate: PICKUP_DATE,
          [field]: field === 'orderDate' ? '2026-12-01' : '1',
          lines: [{ itemId: state.itemId, quantity: '1' }],
        });
      expect(refused.status, field).toBe(422);
      expect(refused.body.code, field).toBe('forbidden_field');
      expect(String(refused.body.message), field).toContain(field);
    }

    // A line discount is the same rule, one level down.
    const lineDiscount = await http()
      .post('/v1/me/orders')
      .set('authorization', `Bearer ${meToken}`)
      .send({
        currency: 'SYP',
        deliveryMethod: 'PICKUP',
        requestedDeliveryDate: PICKUP_DATE,
        lines: [{ itemId: state.itemId, quantity: '1', discountAmount: '5' }],
      });
    expect(lineDiscount.status).toBe(422);
    expect(lineDiscount.body.code).toBe('forbidden_field');

    // Pickup needs a requested day so the factory knows when it is coming.
    const undatedPickup = await http()
      .post('/v1/me/orders')
      .set('authorization', `Bearer ${meToken}`)
      .send({
        currency: 'SYP',
        deliveryMethod: 'PICKUP',
        lines: [{ itemId: state.itemId, quantity: '1' }],
      });
    expect(undatedPickup.status).toBe(400);
    expect(undatedPickup.body.code).toBe('body_validation');
    expect(undatedPickup.body.details.issues).toEqual([
      expect.objectContaining({ path: 'requestedDeliveryDate', code: 'custom' }),
    ]);

    // A signed-in user with no customer record has no account here.
    const unlinked = await http()
      .get('/v1/me/catalog')
      .set('authorization', `Bearer ${readerToken}`);
    expect(unlinked.status).toBe(404);
  });

  it('answers /v1/me with the linked customer, and null for a user with none', async () => {
    // The profile is the app's first call after login: the verified claims
    // plus the sales record linked to them.
    const linked = await http()
      .get('/v1/me')
      .set('authorization', `Bearer ${meToken}`)
      .expect(200);
    expect(linked.body).toMatchObject({
      user: {
        userId: '0190f0aa-0000-7000-8000-0000000000d2',
        role: 'CUSTOMER',
        permissions: [],
      },
      customer: { customerId: state.meCustomerId, code: 'E2E-C-ME' },
      // P0.5: the record exists, so provisioning is READY — readiness is not
      // the same fact as approval or usability.
      provisioning: 'READY',
    });
    // The HTTP body is a view of the reply, not the RPC envelope.
    expect(linked.body).not.toHaveProperty('ok');

    // An unlinked-but-signed-in user is a state the app renders, not an error:
    // `customer` is null and the scoped routes keep their own 404.
    const unlinked = await http()
      .get('/v1/me')
      .set('authorization', `Bearer ${readerToken}`)
      .expect(200);
    expect(unlinked.body.user).toMatchObject({ role: 'STAFF' });
    expect(unlinked.body.customer).toBeNull();
    // No sales record yet: the app retries with backoff instead of guessing
    // from a null customer (P0.5).
    expect(unlinked.body.provisioning).toBe('PENDING');

    // And the route is authenticated: no token, no profile.
    const anonymous = await http().get('/v1/me');
    expect(anonymous.status).toBe(401);
  });

  it('returns the customer order page without the RPC ok field', async () => {
    const page = await http()
      .get('/v1/me/orders?limit=1')
      .set('authorization', `Bearer ${meToken}`)
      .expect(200);

    // Exactly the documented page: an `ok` here would be an undocumented field
    // in the generated client's model.
    expect(Object.keys(page.body).sort()).toEqual([
      'limit',
      'offset',
      'orders',
      'total',
    ]);
    expect(page.body.limit).toBe(1);
    expect(page.body.offset).toBe(0);
    expect(page.body.total).toBeGreaterThanOrEqual(1);
    expect(page.body.orders).toHaveLength(1);
    expect(page.body.orders[0]).not.toHaveProperty('ok');
    expect(page.body.orders[0].customerId).toBe(state.meCustomerId);
  });

  it('cancels a customer order behind an Idempotency-Key and replays the same answer', async () => {
    const placed = await http()
      .post('/v1/me/orders')
      .set('authorization', `Bearer ${meToken}`)
      .send({
        currency: 'SYP',
        deliveryMethod: 'PICKUP',
        requestedDeliveryDate: PICKUP_DATE,
        lines: [{ itemId: state.itemId, quantity: '1' }],
      })
      .expect(201);
    const orderId = placed.body.order.orderId as string;
    expect(placed.body.order.status).toBe('REQUESTED');

    const cancel = await http()
      .post(`/v1/me/orders/${orderId}/cancel`)
      .set('authorization', `Bearer ${meToken}`)
      .set('idempotency-key', 'e2e-me-cancel-1')
      .send({ reason: 'changed my mind' })
      .expect(200);
    expect(cancel.body.order).toMatchObject({ orderId, status: 'CANCELLED' });
    expect(cancel.body).not.toHaveProperty('ok');
    const cancelledVersion = cancel.body.order.version as number;

    // The SAME key and the SAME body: the first answer, replayed. No second
    // transition, no second `status_history` row, no different version.
    const replay = await http()
      .post(`/v1/me/orders/${orderId}/cancel`)
      .set('authorization', `Bearer ${meToken}`)
      .set('idempotency-key', 'e2e-me-cancel-1')
      .send({ reason: 'changed my mind' })
      .expect(200);
    expect(replay.body.order).toMatchObject({ orderId, status: 'CANCELLED' });
    expect(replay.body.order.version).toBe(cancelledVersion);

    // The same key with a DIFFERENT body is a conflict, not a replay.
    const different = await http()
      .post(`/v1/me/orders/${orderId}/cancel`)
      .set('authorization', `Bearer ${meToken}`)
      .set('idempotency-key', 'e2e-me-cancel-1')
      .send({ reason: 'a different reason' });
    expect(different.status).toBe(409);
    expect(different.body.code).toBe('key_conflict');
  });

  it('refuses a customer cancel without a usable Idempotency-Key', async () => {
    const placed = await http()
      .post('/v1/me/orders')
      .set('authorization', `Bearer ${meToken}`)
      .send({
        currency: 'SYP',
        deliveryMethod: 'PICKUP',
        requestedDeliveryDate: PICKUP_DATE,
        lines: [{ itemId: state.itemId, quantity: '1' }],
      })
      .expect(201);
    const orderId = placed.body.order.orderId as string;

    // A state transition cannot be replayed without a key: the header is part
    // of the contract, and its absence is the CLIENT's error.
    const missing = await http()
      .post(`/v1/me/orders/${orderId}/cancel`)
      .set('authorization', `Bearer ${meToken}`)
      .send({});
    expect(missing.status).toBe(400);
    expect(missing.body).toMatchObject({ code: 'header_validation' });
    expect(missing.body.message).toContain('Idempotency-Key');
    expect(typeof missing.body.correlationId).toBe('string');

    // A key outside the table's `VARCHAR(100)` / minimum length is a malformed
    // header, not a 500 from the store.
    const malformed = await http()
      .post(`/v1/me/orders/${orderId}/cancel`)
      .set('authorization', `Bearer ${meToken}`)
      .set('idempotency-key', 'short')
      .send({});
    expect(malformed.status).toBe(400);
    expect(malformed.body).toMatchObject({ code: 'header_validation' });

    // Neither refusal touched the order.
    const unchanged = await http()
      .get(`/v1/me/orders/${orderId}`)
      .set('authorization', `Bearer ${meToken}`)
      .expect(200);
    expect(unchanged.body.order.status).toBe('REQUESTED');

    // The route is scoped by the session: another customer's order is NOT
    // FOUND here, even with a perfectly valid key.
    const foreign = await http()
      .post(`/v1/me/orders/${state.orderId}/cancel`)
      .set('authorization', `Bearer ${meToken}`)
      .set('idempotency-key', 'e2e-me-cancel-foreign-1')
      .send({});
    expect(foreign.status).toBe(404);
    expect(foreign.body.code).toBe('not_found');
  });

  it('hides a priced item that inventory does not know or does not make', async () => {
    // A price row for an item inventory never had (archived after the price
    // was recorded): written straight into the sales schema, because the price
    // list route resolves names through inventory and would refuse it.
    const ghostItemId = '018f0000-0000-7cc2-9d3e-0000000000ee';
    const salesPrisma = salesApp.get(SalesPrisma);
    await salesPrisma.priceListItem.create({
      data: {
        priceListId: state.mePriceListId,
        itemId: ghostItemId,
        itemSku: 'GHOST-1',
        itemName: 'Archived in inventory',
        currency: 'SYP',
        minQty: '1',
        unitPrice: '100',
      },
    });

    const catalog = await http()
      .get('/v1/me/catalog')
      .set('authorization', `Bearer ${meToken}`)
      .expect(200);
    // Only the active finished good stays; the unknown row is not sellable.
    expect(catalog.body.items).toHaveLength(1);
    const only = catalog.body.items[0] as {
      itemId: string;
      availability: { available: string } | null;
      imageKey: string | null;
      imageUrl: string | null;
    };
    expect(only.itemId).toBe(state.itemId);
    expect(only.imageKey).toBeNull();
    expect(only.imageUrl).toBeNull();
    expect(only.availability).not.toBeNull();
    expect(Number(only.availability?.available)).toBeGreaterThan(0);
  });

  it('answers 502 when inventory is silent, instead of an empty shelf', async () => {
    // The service is gone: no consumer on `inventory.availability.check`, so
    // the call times out. Every availability is UNKNOWN — which must not look
    // like "nothing is in stock".
    await inventoryApp.close();

    const response = await http()
      .get('/v1/me/catalog')
      .set('authorization', `Bearer ${meToken}`);
    expect(response.status).toBe(502);
    expect(JSON.stringify(response.body)).not.toContain('availability');
  }, 40_000);
});
