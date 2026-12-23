import { Controller, Get } from '@nestjs/common';
import { Public } from '../src/auth/public.decorator.js';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { SignJWT } from 'jose';
import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { afterAll, beforeAll, describe, it, expect } from 'vitest';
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
import {
  ImageUploadRoute,
  OtpRoute,
} from '../src/throttle/throttler.setup.js';

/**
 * M1.8 verification over real HTTP + real shared Redis (docs/tasks/m1.md):
 *
 *   "with two gateway replicas the limit is shared" — TWO full apps share
 *   ONE Redis (the production wiring: GATEWAY_REDIS_URL read by
 *   AppModule.forRoot, no storage overrides), and the counters trip across
 *   replica boundaries. The OTP route trips the STRICTER limit while the
 *   general budget still has headroom, and the 429s carry the standard
 *   headers + the common error envelope.
 *
 * The windows are tiny (2s) so the suite stays fast; between tests the
 * window rolls over (the budget is per IP+user by design — one process,
 * one IP, so tests rotate identities or wait out the window).
 */

const SUB = '018f0000-0000-7cc2-9d3e-000000000001';
const SID = '018f0000-0000-7cc2-9d3e-000000000002';
const KID = 'e2e-key-1';
const ISSUER = 'bkdash-auth';
const WINDOW_MS = 2_000;

/** The throttle consumers: general, @OtpRoute and @ImageUploadRoute probes. */
@Controller('throttle')
class ThrottleProbeController {
  @Public()
  @Get('general')
  general(): Record<string, boolean> {
    return { ok: true };
  }

  @Public()
  @OtpRoute()
  @Get('otp')
  otp(): Record<string, boolean> {
    return { ok: true };
  }

  @Public()
  @ImageUploadRoute()
  @Get('image-upload')
  imageUpload(): Record<string, boolean> {
    return { ok: true };
  }

  @Get('auth')
  auth(): Record<string, boolean> {
    return { ok: true };
  }
}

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
 * The shared runtime: 5/IP + 2/user per 2s window, 1/OTP-route per 2s,
 * 1/image-upload-route per 2s.
 */
const runtimeEnv = {
  GATEWAY_RATE_LIMIT_IP: '5',
  GATEWAY_RATE_LIMIT_USER: '2',
  GATEWAY_RATE_LIMIT_WINDOW_SECONDS: '2',
  GATEWAY_RATE_LIMIT_OTP: '1',
  GATEWAY_RATE_LIMIT_OTP_WINDOW_SECONDS: '2',
  GATEWAY_RATE_LIMIT_IMAGE_UPLOAD: '1',
  GATEWAY_RATE_LIMIT_IMAGE_UPLOAD_WINDOW_SECONDS: '2',
};

const waitWindow = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, WINDOW_MS + 300));

describe('gateway rate limiting (e2e — two replicas, one shared Redis)', () => {
  let startedRedis: StartedRedis;
  /** The "replicas": two full apps over ONE shared Redis. */
  let appA: INestApplication<App>;
  let appB: INestApplication<App>;
  let signingKey: ReturnType<typeof createPrivateKey>;

  const mint = async (sub: string): Promise<string> =>
    new SignJWT({ role: 'CUSTOMER', permissions: [], sid: SID })
      .setProtectedHeader({ alg: 'RS256', kid: KID, typ: 'JWT' })
      .setSubject(sub)
      .setIssuer(ISSUER)
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(signingKey);

  beforeAll(async () => {
    startedRedis = await startRedis({ password: 'gw-rate-limit-e2e' });
    // The production wiring: AppModule.forRoot reads GATEWAY_REDIS_URL —
    // both stores (throttler + revocations) come from here, no overrides.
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

    const buildApp = async (): Promise<INestApplication<App>> => {
      const moduleRef = await Test.createTestingModule({
        imports: [
          AppModule.forRoot({
            config,
            logger,
            auth,
            runtime: loadGatewayRuntimeConfig(runtimeEnv),
          }),
        ],
        controllers: [ThrottleProbeController],
      }).compile();
      const app = moduleRef.createNestApplication();
      app.useGlobalFilters(new AllExceptionsFilter(logger));
      configureGatewayApp(app, auth.cors);
      await app.init();
      return app;
    };

    appA = await buildApp();
    appB = await buildApp();
  }, 60_000);

  afterAll(async () => {
    delete process.env['GATEWAY_REDIS_URL'];
    await appA?.close();
    await appB?.close();
    await startedRedis?.stop();
  });

  it('the general per-IP limit is SHARED across the two replicas', async () => {
    // The first five hits alternate across the replicas and share one
    // budget.
    for (let i = 0; i < 5; i++) {
      const app = i % 2 === 0 ? appA : appB;
      const response = await request(app.getHttpServer())
        .get('/v1/throttle/general')
        .expect(200);
      // Standard headers on the successes (the default throttler's name is
      // unsuffixed): remaining counts the hits AFTER this one.
      expect(response.headers['x-ratelimit-limit']).toBe('5');
      expect(response.headers['x-ratelimit-remaining']).toBe(
        String(4 - i),
      );
    }

    // The FOURTH hit — through replica B — trips the SHARED budget.
    const blocked = await request(appB.getHttpServer())
      .get('/v1/throttle/general')
      .expect(429);
    expect(blocked.body).toMatchObject({
      code: 'TOO_MANY_REQUESTS',
      message: 'Too many requests, please try again later.',
    });
    // Retry-After (seconds until the fixed window rolls over).
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect(Number(blocked.headers['retry-after'])).toBeLessThanOrEqual(2);
  });

  it('the per-USER limit counts the token sub (authenticated requests)', async () => {
    await waitWindow(); // Roll the per-IP budget over.

    const token = await mint(SUB);
    await request(appA.getHttpServer())
      .get('/v1/throttle/auth')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    await request(appB.getHttpServer())
      .get('/v1/throttle/auth')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    // The THIRD request of the same user — across replicas — is blocked.
    const blocked = await request(appA.getHttpServer())
      .get('/v1/throttle/auth')
      .set('Authorization', `Bearer ${token}`)
      .expect(429);
    expect(blocked.body).toMatchObject({ code: 'TOO_MANY_REQUESTS' });
  });

  it('an unauthenticated client rides the per-IP budget, not the per-user one', async () => {
    await waitWindow();

    // No token: the tracker is the IP. The user budget of the previous
    // test (full) must NOT block an anonymous request.
    await request(appA.getHttpServer()).get('/v1/throttle/general').expect(200);
  });

  it('the OTP route trips the STRICTER limit while the general budget has headroom', async () => {
    await waitWindow();

    // One OTP request spends the otp budget entirely (limit 1) AND one
    // general hit.
    await request(appA.getHttpServer()).get('/v1/throttle/otp').expect(200);

    const blocked = await request(appB.getHttpServer())
      .get('/v1/throttle/otp')
      .expect(429);
    expect(blocked.body).toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    // The named throttler's Retry-After carries the -otp suffix (the v6
    // guard's naming) — the general one stays unsuffixed.
    expect(Number(blocked.headers['retry-after-otp'])).toBeGreaterThan(0);

    // The general budget (limit 5, spent 2) still has headroom: the stricter
    // OTP damper did NOT take the whole API down for this IP.
    await request(appA.getHttpServer()).get('/v1/throttle/general').expect(200);
  });

  it('the image-upload route trips the STRICTER limit while the general budget has headroom', async () => {
    await waitWindow();

    // One upload probe spends the image-upload budget entirely (limit 1) AND
    // one general hit.
    await request(appA.getHttpServer()).get('/v1/throttle/image-upload').expect(200);

    const blocked = await request(appB.getHttpServer())
      .get('/v1/throttle/image-upload')
      .expect(429);
    expect(blocked.body).toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    expect(Number(blocked.headers['retry-after-image-upload'])).toBeGreaterThan(0);

    // The general budget (limit 5, spent 3) still has headroom: the upload
    // damper did not take the whole API down for this IP.
    await request(appA.getHttpServer()).get('/v1/throttle/general').expect(200);
  });

  it('the health probes are never rate-limited (the throttler skips them)', async () => {
    await waitWindow();

    for (let i = 0; i < 12; i++) {
      await request(appA.getHttpServer()).get('/health/live').expect(200);
    }
  });
});
