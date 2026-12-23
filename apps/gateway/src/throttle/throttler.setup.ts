import { Injectable, SetMetadata } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ThrottlerGuard } from '@nestjs/throttler';
import type {
  ThrottlerModuleOptions,
  ThrottlerStorage,
} from '@nestjs/throttler';
import type { Request } from 'express';
import type { GatewayRateLimitConfig } from '../gateway-runtime.config.js';

/**
 * Metadata key of the OTP route marker: the M1.9 OTP routes (and this
 * milestone's e2e probe) decorate themselves with `@OtpRoute()` so the
 * stricter `otp` throttler knows where to apply — a global named throttler
 * would otherwise spend the strict OTP budget on EVERY route.
 */
export const OTP_ROUTE_KEY = 'bkdash.otpRoute';

/** Marks a route (or a whole controller) as an OTP route. */
export const OtpRoute = (): MethodDecorator & ClassDecorator =>
  SetMetadata(OTP_ROUTE_KEY, true);

/**
 * Metadata key of the image-upload route marker: `POST /v1/items/images`
 * carries `@ImageUploadRoute()` so the stricter `image-upload` throttler
 * applies only there. Uploads accept up to 5 MiB of base64 JSON, so a
 * per-user budget below the general ceiling keeps one client from spending its
 * whole request budget on expensive writes.
 */
export const IMAGE_UPLOAD_ROUTE_KEY = 'bkdash.imageUploadRoute';

/** Marks a route (or a whole controller) as an item-image upload route. */
export const ImageUploadRoute = (): MethodDecorator & ClassDecorator =>
  SetMetadata(IMAGE_UPLOAD_ROUTE_KEY, true);

/**
 * The shared-health-module probe paths — the throttler skips them for the
 * same reason the JWT guard does (the k8s probes cannot carry decorators
 * and must never be rate-limited away).
 */
/**
 * Readiness/liveness and the M6.9 scrape endpoint: Kubernetes and Prometheus
 * must reach them even while the API sheds load.
 */
const HEALTH_PROBES = /^\/(health\/(live|ready)|metrics)\/?$/;

/**
 * The framework's throttler guard with ONE behavioral addition: the health
 * probes are skipped entirely (they must answer even while the rest of the
 * API sheds load). Trackers, keys and the throttler list all ride the
 * module options (buildThrottlerOptions) — no other override.
 */
@Injectable()
export class GatewayThrottlerGuard extends ThrottlerGuard {
  protected override async shouldSkip(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    return HEALTH_PROBES.test(request.path ?? '');
  }
}

/**
 * Builds the `ThrottlerModuleOptions` (docs/tasks/m1.md M1.8): named
 * throttlers over ONE shared store —
 *
 * - `default`: the GENERAL window limit, per IP for anonymous requests and
 *   per USER (the token's `sub`) for authenticated ones — "a general limit
 *   per IP and user", each request counted on the most specific identity
 *   available (the limit is resolvable per request for exactly this).
 * - `otp`: the STRICTER limit, applied ONLY where the route (or its
 *   controller) carries `@OtpRoute()` (`skipIf` gates it on the marker),
 *   keyed per IP — OTP routes are unauthenticated, so a client flooding
 *   `/otp/request` trips it long before the general IP budget.
 * - `image-upload`: the STRICTER limit, applied ONLY where the route (or its
 *   controller) carries `@ImageUploadRoute()` (`skipIf` gates it on the
 *   marker), keyed per user for the authenticated upload route (per IP if it
 *   were ever anonymous) - image uploads are the most expensive request the
 *   API accepts, so they get their own damper below the general ceiling.
 *
 * The keys are the design's `rl:{scope}:{key}` VERBATIM (no hashing): the
 * scope names the limiter (`general-ip`, `general-user`, `otp-ip`,
 * `image-upload-user`), the key
 * is the identifier. Readable keys make `redis-cli` a debugging tool.
 */
export function buildThrottlerOptions(options: {
  rateLimit: GatewayRateLimitConfig;
  storage: ThrottlerStorage;
}): ThrottlerModuleOptions {
  const reflector = new Reflector();

  const trackerOf = (request: Request): string => {
    const auth = request.auth;
    if (auth?.sub) {
      // The '|' separator never appears in a uuid or an IP (IPv6 has only
      // ':'), so the key builder can split it unambiguously.
      return `user|${auth.sub}`;
    }
    return `ip|${request.ip ?? 'unknown'}`;
  };

  return {
    throttlers: [
      {
        name: 'default',
        // One general budget, two scopes: the authenticated request is
        // limited per USER, the anonymous one per IP.
        limit: (context: ExecutionContext): number => {
          const request = context.switchToHttp().getRequest<Request>();
          return request.auth?.sub
            ? options.rateLimit.userLimit
            : options.rateLimit.ipLimit;
        },
        ttl: options.rateLimit.windowSeconds * 1000,
      },
      {
        name: 'otp',
        limit: options.rateLimit.otpLimit,
        ttl: options.rateLimit.otpWindowSeconds * 1000,
        skipIf: (context: ExecutionContext): boolean => {
          const isOtp = reflector.getAllAndOverride<boolean>(OTP_ROUTE_KEY, [
            context.getHandler(),
            context.getClass(),
          ]);
          return !isOtp;
        },
      },
      {
        name: 'image-upload',
        limit: options.rateLimit.imageUploadLimit,
        ttl: options.rateLimit.imageUploadWindowSeconds * 1000,
        skipIf: (context: ExecutionContext): boolean => {
          const isImageUpload = reflector.getAllAndOverride<boolean>(
            IMAGE_UPLOAD_ROUTE_KEY,
            [context.getHandler(), context.getClass()],
          );
          return !isImageUpload;
        },
      },
    ],
    storage: options.storage,
    getTracker: (request: Record<string, unknown>): string =>
      trackerOf(request as unknown as Request),
    generateKey: (
      _context: ExecutionContext,
      tracker: string,
      throttlerName: string,
    ): string => {
      const separator = tracker.indexOf('|');
      const kind = tracker.slice(0, separator);
      const identity = tracker.slice(separator + 1);
      // 'default' is the general budget; every other name names its own
      // scope (the stricter otp and image-upload budgets).
      const scope =
        throttlerName === 'default'
          ? `general-${kind}`
          : `${throttlerName}-${kind}`;
      return `rl:${scope}:${identity}`;
    },
    // The envelope's message; the shared filter renders code
    // TOO_MANY_REQUESTS for the 429.
    errorMessage: 'Too many requests, please try again later.',
  };
}
