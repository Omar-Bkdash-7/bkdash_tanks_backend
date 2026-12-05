import {
  Body,
  Controller,
  Post,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { SignJWT } from 'jose';
import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startRedis, type StartedRedis } from '@bkdash/testing';
import {
  AllExceptionsFilter,
  createLogger,
  type AppConfig,
} from '@bkdash/common';
import { AppModule } from '../src/app.module.js';
import { loadGatewayAuthConfig } from '../src/auth/gateway-auth.config.js';
import { loadGatewayRuntimeConfig } from '../src/gateway-runtime.config.js';
import { configureGatewayApp } from '../src/gateway.setup.js';

/**
 * P0.1 verification over real HTTP + real shared Redis: the gateway-wide
 * `Idempotency-Key` guard. The store's script semantics are in the int spec;
 * this proves the wiring and the answers a client sees:
 *
 * - the same key + same body replays the first 201 and never runs the handler
 *   twice, even when the JSON key order changed;
 * - a different body is 409 key_conflict; a concurrent identical request is
 *   409 request_in_progress;
 * - a missing key still runs the write (the header is optional on routes that
 *   already existed); a malformed key is 400 header_validation;
 * - the scope is the user + path, so the same key is free for another user or
 *   another document;
 * - an exempt auth route ignores the header.
 */

const SUB = '018f0000-0000-7cc2-9d3e-0000000000a1';
const OTHER_SUB = '018f0000-0000-7cc2-9d3e-0000000000a2';
const SID = '018f0000-0000-7cc2-9d3e-0000000000b1';
const KID = 'e2e-key-1';
const ISSUER = 'bkdash-auth';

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

let executions = 0;
let slowStarted: Promise<void>;
let signalSlowStarted: () => void;
let slowRelease: Promise<void>;
let signalSlowRelease: () => void;

function resetSlowBarrier(): void {
  slowStarted = new Promise<void>((resolve) => {
    signalSlowStarted = resolve;
  });
  slowRelease = new Promise<void>((resolve) => {
    signalSlowRelease = resolve;
  });
}

@Controller('idempotency-probe')
class IdempotencyProbeController {
  @Post()
  create(@Body() body: unknown): { run: number; body: unknown } {
    executions += 1;
    return { run: executions, body };
  }

  @Post('other')
  other(): { run: number } {
    executions += 1;
    return { run: executions };
  }

  @Post('slow')
  async slow(): Promise<{ run: number }> {
    executions += 1;
    signalSlowStarted();
    await slowRelease;
    return { run: executions };
  }
}

/**
 * The class name is the policy key: `AuthController_logout` is the reasoned
 * exemption, so this probe must be the same operation id the real route has.
 * It is a separate controller here because this suite has no auth service.
 */
@Controller('auth-probe')
class AuthController {
  @Post('logout')
  logout(): { ok: boolean } {
    return { ok: true };
  }
}

describe('gateway Idempotency-Key replay (e2e — real Redis)', () => {
  let startedRedis: StartedRedis;
  let app: INestApplication<App>;
  let signingKey: ReturnType<typeof createPrivateKey>;
  let token: string;
  let otherToken: string;

  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    startedRedis = await startRedis({ password: 'gw-idempotency-e2e' });
    process.env['GATEWAY_REDIS_URL'] = startedRedis.url;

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
    });

    const mint = async (sub: string): Promise<string> =>
      new SignJWT({ role: 'ADMIN', permissions: [], sid: SID })
        .setProtectedHeader({ alg: 'RS256', kid: KID, typ: 'JWT' })
        .setSubject(sub)
        .setIssuer(ISSUER)
        .setIssuedAt()
        .setExpirationTime('15m')
        .sign(signingKey);

    token = await mint(SUB);
    otherToken = await mint(OTHER_SUB);

    const moduleRef = await Test.createTestingModule({
      imports: [
        AppModule.forRoot({
          config,
          logger,
          auth,
          runtime: loadGatewayRuntimeConfig({
            GATEWAY_RATE_LIMIT_IP: '1000',
            GATEWAY_RATE_LIMIT_USER: '1000',
            GATEWAY_RATE_LIMIT_OTP: '100',
          }),
        }),
      ],
      controllers: [IdempotencyProbeController, AuthController],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalFilters(new AllExceptionsFilter(logger));
    configureGatewayApp(app, auth.cors);
    await app.init();
  }, 60_000);

  afterAll(async () => {
    delete process.env['GATEWAY_REDIS_URL'];
    await app?.close();
    await startedRedis?.stop();
  });

  beforeEach(() => {
    executions = 0;
    resetSlowBarrier();
  });

  afterEach(() => {
    signalSlowRelease();
  });

  it('replays the first 201 for the same key and body, in any key order', async () => {
    const first = await http()
      .post('/v1/idempotency-probe')
      .set('authorization', `Bearer ${token}`)
      .set('idempotency-key', 'e2e-idem-1')
      .send({ a: 1, b: { d: 4, c: 3 } })
      .expect(201);
    expect(first.body).toMatchObject({ run: 1 });

    const replay = await http()
      .post('/v1/idempotency-probe')
      .set('authorization', `Bearer ${token}`)
      .set('idempotency-key', 'e2e-idem-1')
      .send({ b: { c: 3, d: 4 }, a: 1 })
      .expect(201);
    expect(replay.body).toEqual(first.body);
    expect(executions).toBe(1);
  });

  it('refuses the same key with a different body as 409 key_conflict', async () => {
    await http()
      .post('/v1/idempotency-probe')
      .set('authorization', `Bearer ${token}`)
      .set('idempotency-key', 'e2e-idem-2')
      .send({ a: 1 })
      .expect(201);

    const different = await http()
      .post('/v1/idempotency-probe')
      .set('authorization', `Bearer ${token}`)
      .set('idempotency-key', 'e2e-idem-2')
      .send({ a: 2 })
      .expect(409);
    expect(different.body).toMatchObject({ code: 'key_conflict' });
    expect(executions).toBe(1);
  });

  it('refuses a concurrent identical request as 409 request_in_progress', async () => {
    const pending = http()
      .post('/v1/idempotency-probe/slow')
      .set('authorization', `Bearer ${token}`)
      .set('idempotency-key', 'e2e-idem-slow')
      .send({})
      .then((response) => response);

    await slowStarted;
    const concurrent = await http()
      .post('/v1/idempotency-probe/slow')
      .set('authorization', `Bearer ${token}`)
      .set('idempotency-key', 'e2e-idem-slow')
      .send({})
      .expect(409);
    expect(concurrent.body).toMatchObject({ code: 'request_in_progress' });
    expect(executions).toBe(1);

    signalSlowRelease();
    const first = await pending;
    expect(first.status).toBe(201);
  });

  it('still runs a write without a key, and rejects a malformed key', async () => {
    await http()
      .post('/v1/idempotency-probe')
      .set('authorization', `Bearer ${token}`)
      .send({ a: 1 })
      .expect(201);
    expect(executions).toBe(1);

    const malformed = await http()
      .post('/v1/idempotency-probe')
      .set('authorization', `Bearer ${token}`)
      .set('idempotency-key', 'short')
      .send({ a: 1 })
      .expect(400);
    expect(malformed.body).toMatchObject({ code: 'header_validation' });
    expect(executions).toBe(1);
  });

  it('scopes the key by user and by path', async () => {
    await http()
      .post('/v1/idempotency-probe')
      .set('authorization', `Bearer ${token}`)
      .set('idempotency-key', 'e2e-idem-scope')
      .send({ a: 1 })
      .expect(201);

    // Another user: a different scope, so the write runs.
    await http()
      .post('/v1/idempotency-probe')
      .set('authorization', `Bearer ${otherToken}`)
      .set('idempotency-key', 'e2e-idem-scope')
      .send({ a: 1 })
      .expect(201);

    // Another document path: also a different scope.
    await http()
      .post('/v1/idempotency-probe/other')
      .set('authorization', `Bearer ${token}`)
      .set('idempotency-key', 'e2e-idem-scope')
      .send({ a: 1 })
      .expect(201);

    expect(executions).toBe(3);
  });

  it('ignores the header on an exempt auth/session operation', async () => {
    for (let i = 0; i < 2; i++) {
      await http()
        .post('/v1/auth-probe/logout')
        .set('authorization', `Bearer ${token}`)
        .set('idempotency-key', 'e2e-idem-auth')
        .send({})
        .expect(201);
    }
    expect(executions).toBe(0);
  });
});
