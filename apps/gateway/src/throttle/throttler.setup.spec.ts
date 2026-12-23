import { describe, it, expect, vi } from 'vitest';
import { SetMetadata } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import {
  GatewayThrottlerGuard,
  IMAGE_UPLOAD_ROUTE_KEY,
  ImageUploadRoute,
  OTP_ROUTE_KEY,
  OtpRoute,
  buildThrottlerOptions,
} from './throttler.setup.js';
import type {
  ThrottlerModuleOptions,
  ThrottlerOptions,
  ThrottlerStorage,
} from '@nestjs/throttler';
import type { GatewayRateLimitConfig } from '../gateway-runtime.config.js';

/**
 * The throttler wiring in isolation: the trackers (user for authenticated
 * requests, IP for anonymous), the design-verbatim keys (`rl:{scope}:{key}`)
 * and the OTP route marker that gates the stricter throttler.
 */

const rateLimit: GatewayRateLimitConfig = {
  ipLimit: 120,
  userLimit: 60,
  windowSeconds: 60,
  otpLimit: 10,
  otpWindowSeconds: 120,
  imageUploadLimit: 4,
  imageUploadWindowSeconds: 300,
};

const storage = {} as ThrottlerStorage;

const SUB = '018f0000-0000-7cc2-9d3e-000000000001';

function contextOf(options: {
  authSub?: string;
  ip?: string;
  otpRoute?: boolean;
  imageUploadRoute?: boolean;
}): ExecutionContext {
  const request = {
    path: '/v1/somewhere',
    ...(options.authSub ? { auth: { sub: options.authSub } } : {}),
    ...(options.ip ? { ip: options.ip } : {}),
  };
  const handler = vi.fn();
  if (options.otpRoute) {
    // Exactly what the @OtpRoute decorator does to a route handler.
    SetMetadata(OTP_ROUTE_KEY, true)(handler as never);
  }
  if (options.imageUploadRoute) {
    SetMetadata(IMAGE_UPLOAD_ROUTE_KEY, true)(handler as never);
  }
  const clazz = vi.fn();
  return {
    switchToHttp: () => ({ getRequest: () => request }),
    getHandler: () => handler,
    getClass: () => clazz,
  } as unknown as ExecutionContext;
}

describe('buildThrottlerOptions (M1.8)', () => {
  // The builder returns the OBJECT form of the union (v6's
  // `ThrottlerModuleOptions` is also `ThrottlerOptions[]`); narrowing once
  // here keeps every assertion below property-checked.
  const options = buildThrottlerOptions({
    rateLimit,
    storage,
  }) as Exclude<ThrottlerModuleOptions, ThrottlerOptions[]>;

  it('defines three throttlers: the general one and the two stricter route-gated ones', () => {
    expect(options.throttlers.map((t) => t.name)).toEqual([
      'default',
      'otp',
      'image-upload',
    ]);
    expect(options.throttlers[0]?.ttl).toBe(60_000);
    expect(options.throttlers[1]?.ttl).toBe(120_000);
    expect(options.throttlers[2]?.ttl).toBe(300_000);
  });

  it('the general limit is per USER for authenticated requests and per IP for anonymous ones', async () => {
    const defaultThrottler = options.throttlers[0]!;
    const limit = defaultThrottler.limit as (ctx: ExecutionContext) => number;

    expect(limit(contextOf({ authSub: SUB }))).toBe(60);
    expect(limit(contextOf({ ip: '10.0.0.1' }))).toBe(120);
  });

  it('the OTP throttler applies ONLY where @OtpRoute marks the route', async () => {
    const otpThrottler = options.throttlers[1]!;
    const skipIf = otpThrottler.skipIf!;

    expect(skipIf(contextOf({ otpRoute: true }))).toBe(false);
    expect(skipIf(contextOf({}))).toBe(true);
  });

  it('the image-upload throttler applies ONLY where @ImageUploadRoute marks the route', async () => {
    const imageUploadThrottler = options.throttlers[2]!;
    const skipIf = imageUploadThrottler.skipIf!;

    expect(skipIf(contextOf({ imageUploadRoute: true }))).toBe(false);
    expect(skipIf(contextOf({}))).toBe(true);
    expect(imageUploadThrottler.limit).toBe(4);
  });

  it('the tracker is the user when the JWT guard ran, the IP otherwise', async () => {
    expect(
      await options.getTracker!(
        { auth: { sub: SUB } } as Record<string, unknown>,
        contextOf({}),
      ),
    ).toBe(`user|${SUB}`);
    expect(
      await options.getTracker!(
        { ip: '203.0.113.7' } as Record<string, unknown>,
        contextOf({}),
      ),
    ).toBe('ip|203.0.113.7');
    // An IPv6 address keeps its colons — the '|' separator is unambiguous.
    expect(
      await options.getTracker!(
        { ip: '::ffff:203.0.113.7' } as Record<string, unknown>,
        contextOf({}),
      ),
    ).toBe('ip|::ffff:203.0.113.7');
  });

  it('the keys are the design-verbatim rl:{scope}:{key} — readable, no hashing', async () => {
    const tracker = (await options.getTracker!(
      { ip: '203.0.113.7' } as Record<string, unknown>,
      contextOf({}),
    )) as string;

    expect(options.generateKey!(contextOf({}), tracker, 'default')).toBe(
      'rl:general-ip:203.0.113.7',
    );
    expect(options.generateKey!(contextOf({}), tracker, 'otp')).toBe(
      'rl:otp-ip:203.0.113.7',
    );

    const userTracker = (await options.getTracker!(
      { auth: { sub: SUB } } as Record<string, unknown>,
      contextOf({}),
    )) as string;
    expect(options.generateKey!(contextOf({}), userTracker, 'default')).toBe(
      `rl:general-user:${SUB}`,
    );
    expect(options.generateKey!(contextOf({}), userTracker, 'image-upload')).toBe(
      `rl:image-upload-user:${SUB}`,
    );
    expect(options.generateKey!(contextOf({}), tracker, 'image-upload')).toBe(
      'rl:image-upload-ip:203.0.113.7',
    );
  });

  it('the 429 message is client-facing (the envelope renders code TOO_MANY_REQUESTS)', () => {
    expect(options.errorMessage).toBe(
      'Too many requests, please try again later.',
    );
  });
});

describe('@OtpRoute marker', () => {
  it('sets the metadata the otp throttler gates on', () => {
    class Probe {
      @OtpRoute()
      handler(): void {}
    }
    const metadata = Reflect.getMetadata(
      OTP_ROUTE_KEY,
      Probe.prototype.handler,
    );
    expect(metadata).toBe(true);
  });
});

describe('@ImageUploadRoute marker', () => {
  it('sets the metadata the image-upload throttler gates on', () => {
    class Probe {
      @ImageUploadRoute()
      handler(): void {}
    }
    const metadata = Reflect.getMetadata(
      IMAGE_UPLOAD_ROUTE_KEY,
      Probe.prototype.handler,
    );
    expect(metadata).toBe(true);
  });
});

describe('GatewayThrottlerGuard', () => {
  it('skips the health probes (they must answer while the API sheds load)', async () => {
    const guard = new GatewayThrottlerGuard(
      buildThrottlerOptions({ rateLimit, storage }),
      storage,
      new (class {
        getAllAndOverride(): unknown {
          return undefined;
        }
      })() as never,
    );

    const probeContext = contextOf({ ip: '10.0.0.1' });
    (probeContext.switchToHttp().getRequest() as { path: string }).path =
      '/health/live';
    await expect(guard.canActivate(probeContext)).resolves.toBe(true);
  });
});
