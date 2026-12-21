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
  NOTIFICATION_DEVICE_REGISTER_RPC,
  NOTIFICATION_DEVICE_REMOVE_RPC,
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
 * P0.7 device registry over HTTP: `POST /v1/devices` and
 * `DELETE /v1/devices/:id`, over a fake domain transport (no broker/DB).
 * The gateway owns auth, input validation, ownership scoping and the response
 * shape; the notification service owns the device table and FCM.
 */

const KID = 'e2e-key-1';
const ISSUER = 'bkdash-auth';
const SUB = '0190f0aa-0000-7000-8000-0000000000c1';
const SID = '0190f0aa-0000-7000-8000-0000000000d1';
const DEVICE_ID = '0190f0aa-0000-7000-8000-0000000000e1';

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
  readonly replies = new Map<string, (payload: Record<string, unknown>) => unknown>();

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

const device = {
  id: DEVICE_ID,
  platform: 'ANDROID',
  locale: 'ar',
  createdAt: '2026-12-20T10:00:00.000Z',
};

describe('gateway device registry routes (e2e, P0.7)', () => {
  let gateway: INestApplication<App>;
  let signingKey: ReturnType<typeof createPrivateKey>;
  let customerToken: string;
  const transport = new FakeTransport();
  const rateCache = new ExchangeRateCache();

  const mint = async (role: 'CUSTOMER' | 'STAFF'): Promise<string> =>
    new SignJWT({ role, permissions: [], sid: SID })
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

    customerToken = await mint('CUSTOMER');
  }, 30_000);

  afterAll(async () => {
    await gateway?.close();
  });

  const http = () => request(gateway.getHttpServer());

  it('requires a bearer token for registration and removal', async () => {
    await http()
      .post('/v1/devices')
      .send({ token: 'fcm-token', platform: 'ANDROID' })
      .expect(401);
    await http().delete(`/v1/devices/${DEVICE_ID}`).expect(401);
  });

  it('validates the body before calling the notification service', async () => {
    const before = transport.calls.length;
    const missing = await http()
      .post('/v1/devices')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ platform: 'ANDROID' })
      .expect(400);
    expect(missing.body.code).toBe('body_validation');

    await http()
      .post('/v1/devices')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ token: 'fcm-token', platform: 'ANDROID', userId: 'other' })
      .expect(400);

    expect(transport.calls.length).toBe(before);
  });

  it('registers the device under the token subject (never a body user)', async () => {
    transport.reply(NOTIFICATION_DEVICE_REGISTER_RPC, () => ({
      ok: true,
      device,
    }));

    const response = await http()
      .post('/v1/devices')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        token: 'fcm-token-123',
        platform: 'ANDROID',
        locale: 'ar',
      })
      .expect(201);

    expect(response.body).toEqual({ device });
    expect(response.body.ok).toBeUndefined();
    expect(transport.calls.at(-1)).toEqual({
      queue: NOTIFICATION_DEVICE_REGISTER_RPC,
      payload: {
        userId: SUB,
        token: 'fcm-token-123',
        platform: 'ANDROID',
        locale: 'ar',
      },
    });
  });

  it('removes only the caller device (opt-out) and reports whether it existed', async () => {
    transport.reply(NOTIFICATION_DEVICE_REMOVE_RPC, () => ({
      ok: true,
      removed: true,
    }));

    const removed = await http()
      .delete(`/v1/devices/${DEVICE_ID}`)
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(200);
    expect(removed.body).toEqual({ removed: true });
    expect(transport.calls.at(-1)).toEqual({
      queue: NOTIFICATION_DEVICE_REMOVE_RPC,
      payload: { userId: SUB, deviceId: DEVICE_ID },
    });

    transport.reply(NOTIFICATION_DEVICE_REMOVE_RPC, () => ({
      ok: true,
      removed: false,
    }));
    const again = await http()
      .delete(`/v1/devices/${DEVICE_ID}`)
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(200);
    expect(again.body).toEqual({ removed: false });
  });

  it('rejects a non-UUID device id without calling the service', async () => {
    const before = transport.calls.length;
    const response = await http()
      .delete('/v1/devices/not-a-uuid')
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(400);
    expect(response.body.code).toBe('path_validation');
    expect(transport.calls.length).toBe(before);
  });
});
