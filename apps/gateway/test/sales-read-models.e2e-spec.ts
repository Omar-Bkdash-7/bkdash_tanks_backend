import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorageService } from '@nestjs/throttler';
import { SignJWT } from 'jose';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AllExceptionsFilter,
  createLogger,
  type AppConfig,
} from '@bkdash/common';
import {
  SALES_CUSTOMERS_AGING_RPC,
  SALES_CUSTOMERS_EXPOSURE_RPC,
} from '@bkdash/contracts';

import { AppModule } from '../src/app.module.js';
import { loadGatewayAuthConfig } from '../src/auth/gateway-auth.config.js';
import { loadGatewayRuntimeConfig } from '../src/gateway-runtime.config.js';
import { configureGatewayApp } from '../src/gateway.setup.js';
import { InMemoryRevocationStore } from '../src/revocation/revocation.store.js';
import { ExchangeRateCache } from '../src/finance/exchange-rates.js';
import { EXCHANGE_RATES } from '../src/tokens.js';
import type { DomainRpcTransport } from '../src/domain/domain-rpc.client.js';

/**
 * P0.6's two read models over HTTP: `GET /v1/customers/{id}/exposure` and
 * `GET /v1/reports/receivables-aging`.
 *
 * The business arithmetic belongs to sales and is pinned there
 * (`apps/sales/test/reports.int-spec.ts`: ledger sums, buckets, headroom,
 * `invalid_fx_rate`). What only the gateway can get wrong is the mapping: the
 * official rate it hands to sales is the one the deployment's cache holds, a
 * cache with no rate is `422 missing_fx_rate` rather than a guessed rate, the
 * permission is the route's own, and neither answer carries the RPC's `ok`.
 *
 * A fake domain transport keeps this a route test — the numbers it echoes are
 * the service's, and asserting them here would test the double.
 */

const KID = 'e2e-key-1';
const ISSUER = 'bkdash-auth';
const SUB = '0190f0aa-0000-7000-8000-0000000000c1';
const SID = '0190f0aa-0000-7000-8000-0000000000d1';
const CUSTOMER_ID = '0190f0aa-0000-7000-8000-0000000000f1';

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

interface Call {
  queue: string;
  payload: Record<string, unknown>;
}

class FakeTransport implements DomainRpcTransport {
  readonly calls: Call[] = [];
  readonly replies = new Map<
    string,
    (payload: Record<string, unknown>) => unknown
  >();

  reply(queue: string, handler: (payload: Record<string, unknown>) => unknown): void {
    this.replies.set(queue, handler);
  }

  async request<T = unknown>(
    _exchange: string,
    routingKey: string,
    payload: unknown,
  ): Promise<T> {
    const body = payload as Record<string, unknown>;
    this.calls.push({ queue: routingKey, payload: body });
    const handler = this.replies.get(routingKey);
    if (handler === undefined) {
      throw new Error(`no fake reply for ${routingKey}`);
    }
    return handler(body) as T;
  }
}

/** A customer with a secondary-currency balance and no credit limit. */
const customerExposure = {
  customerId: CUSTOMER_ID,
  code: 'CUS-001',
  name: 'Damascus Wholesale',
  balances: [
    { currency: 'SYP', amount: '100000' },
    { currency: 'USD', amount: '100' },
  ],
  exposureBase: '1600000',
  creditLimitBase: null,
  headroomBase: null,
  overLimit: false,
};

const openInvoice = {
  invoiceId: '0190f0aa-0000-7000-8000-0000000000f2',
  invoiceNo: 'INV-2026-000123',
  customerId: CUSTOMER_ID,
  currency: 'SYP',
  invoiceDate: '2026-11-20',
  dueDate: '2026-12-20',
  total: '14500',
  paidAmount: '0',
  outstanding: '14500',
  daysOverdue: -20,
  bucket: 'NOT_DUE',
};

describe('gateway sales read models (e2e)', () => {
  let gateway: INestApplication<App>;
  let signingKey: ReturnType<typeof createPrivateKey>;
  let salesReaderToken: string;
  let reportsReaderToken: string;
  const transport = new FakeTransport();
  const rateCache = new ExchangeRateCache();

  const mint = async (permissions: string[]): Promise<string> =>
    new SignJWT({ role: 'STAFF', permissions, sid: SID })
      .setProtectedHeader({ alg: 'RS256', kid: KID, typ: 'JWT' })
      .setSubject(SUB)
      .setIssuer(ISSUER)
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(signingKey);

  beforeAll(async () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });
    signingKey = createPrivateKey(
      privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    );
    const logger = createLogger({ level: 'silent' });
    const auth = loadGatewayAuthConfig({
      GATEWAY_JWT_PUBLIC_KEY: publicKey
        .export({ type: 'spki', format: 'pem' })
        .toString(),
      GATEWAY_JWT_KID: KID,
      GATEWAY_JWT_ISSUER: ISSUER,
      GATEWAY_CORS_ORIGINS: 'http://front.local',
    });

    const moduleRef = await Test.createTestingModule({
      imports: [
        AppModule.forRoot({
          config,
          logger,
          auth,
          runtime: loadGatewayRuntimeConfig({}),
          throttlerStorage: new ThrottlerStorageService(),
          revocationStore: new InMemoryRevocationStore(),
          domainTransport: transport,
        }),
      ],
    })
      .overrideProvider(EXCHANGE_RATES)
      .useValue(rateCache)
      .compile();

    gateway = moduleRef.createNestApplication();
    gateway.useGlobalFilters(new AllExceptionsFilter(logger));
    configureGatewayApp(gateway, auth.cors);
    await gateway.init();

    salesReaderToken = await mint(['sales:read']);
    reportsReaderToken = await mint(['reports:read']);
  }, 30_000);

  afterAll(async () => {
    await gateway?.close();
  });

  const http = () => request(gateway.getHttpServer());

  it('needs a token, and the route’s own permission', async () => {
    await http().get(`/v1/customers/${CUSTOMER_ID}/exposure`).expect(401);
    await http().get('/v1/reports/receivables-aging').expect(401);

    // Reading the books is reports:read, reading a customer is sales:read.
    await http()
      .get(`/v1/customers/${CUSTOMER_ID}/exposure`)
      .set('Authorization', `Bearer ${reportsReaderToken}`)
      .expect(403);
    await http()
      .get('/v1/reports/receivables-aging')
      .set('Authorization', `Bearer ${salesReaderToken}`)
      .expect(403);
  });

  it('hands sales the official rate the gateway holds, and echoes it back', async () => {
    rateCache.setBaseCurrency('SYP');
    rateCache.set('USD', '12500');
    transport.reply(SALES_CUSTOMERS_EXPOSURE_RPC, () => ({
      ok: true,
      fxRate: '12500.000000',
      customers: [customerExposure],
      totalExposureBase: '1600000',
    }));

    const response = await http()
      .get(`/v1/customers/${CUSTOMER_ID}/exposure`)
      .set('Authorization', `Bearer ${salesReaderToken}`)
      .expect(200);

    // The rate is the gateway's, never a query parameter: two callers cannot
    // get two answers for the same ledger.
    expect(transport.calls.at(-1)?.payload).toEqual({
      customerId: CUSTOMER_ID,
      fxRate: '12500.000000',
    });
    expect(response.body.ok).toBeUndefined();
    expect(response.body.fxRate).toBe('12500.000000');
    expect(response.body.totalExposureBase).toBe('1600000');
    // No credit limit is `null` headroom, not a zero that reads as cash-only.
    expect(response.body.customers[0]).toMatchObject({
      creditLimitBase: null,
      headroomBase: null,
      overLimit: false,
    });
  });

  it('asks without a rate when the cache holds none, and answers 422', async () => {
    rateCache.clear();
    transport.reply(SALES_CUSTOMERS_EXPOSURE_RPC, () => ({
      ok: false,
      reason: 'missing_fx_rate',
    }));

    const response = await http()
      .get(`/v1/customers/${CUSTOMER_ID}/exposure`)
      .set('Authorization', `Bearer ${salesReaderToken}`)
      .expect(422);

    // No rate is sent rather than a guessed 1: sales refuses the calculation.
    expect(transport.calls.at(-1)?.payload).toEqual({ customerId: CUSTOMER_ID });
    expect(response.body.code).toBe('missing_fx_rate');
  });

  it('maps an unknown customer to 404', async () => {
    transport.reply(SALES_CUSTOMERS_EXPOSURE_RPC, () => ({
      ok: false,
      reason: 'customer_not_found',
    }));

    const response = await http()
      .get(`/v1/customers/${CUSTOMER_ID}/exposure`)
      .set('Authorization', `Bearer ${salesReaderToken}`)
      .expect(404);

    expect(response.body.code).toBe('customer_not_found');
  });

  it('forwards the aging filters and keeps the totals and buckets', async () => {
    transport.reply(SALES_CUSTOMERS_AGING_RPC, () => ({
      ok: true,
      asOf: '2026-11-30',
      rows: [openInvoice],
      totals: [{ currency: 'SYP', outstanding: '14500' }],
      buckets: [{ bucket: 'NOT_DUE', outstanding: '14500' }],
    }));

    const response = await http()
      .get(
        `/v1/reports/receivables-aging?asOf=2026-11-30&currency=SYP&customerId=${CUSTOMER_ID}`,
      )
      .set('Authorization', `Bearer ${reportsReaderToken}`)
      .expect(200);

    expect(response.body.ok).toBeUndefined();
    // The report always says which day it is about: the same invoice buckets
    // differently tomorrow.
    expect(response.body.asOf).toBe('2026-11-30');
    expect(response.body.totals).toEqual([{ currency: 'SYP', outstanding: '14500' }]);
    expect(response.body.buckets).toEqual([
      { bucket: 'NOT_DUE', outstanding: '14500' },
    ]);
    expect(response.body.rows[0]).toMatchObject({
      invoiceNo: 'INV-2026-000123',
      daysOverdue: -20,
      bucket: 'NOT_DUE',
    });
    expect(transport.calls.at(-1)?.payload).toEqual({
      asOf: '2026-11-30',
      currency: 'SYP',
      customerId: CUSTOMER_ID,
    });
  });

  /**
   * The route used to document `422 invalid_currency | customer_not_found` and
   * answered 502 for both: sales' aging computation has no refusal path (it
   * filters and aggregates), and the gateway's response schema is the success
   * shape only, so a refusal would fail validation. The filters are a report
   * narrowing, and narrowing to nothing is an empty report.
   */
  it('answers an empty report when a filter matches no open invoice', async () => {
    transport.reply(SALES_CUSTOMERS_AGING_RPC, () => ({
      ok: true,
      asOf: '2026-11-30',
      rows: [],
      totals: [],
      buckets: [],
    }));

    const response = await http()
      .get('/v1/reports/receivables-aging?currency=XYZ&asOf=2026-11-30')
      .set('Authorization', `Bearer ${reportsReaderToken}`)
      .expect(200);

    expect(response.body).toMatchObject({ rows: [], totals: [], buckets: [] });
    expect(response.body.asOf).toBe('2026-11-30');
  });
});
