import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { LOGGER } from '@bkdash/common';
import type { Request } from 'express';
import type { Logger as PinoLogger } from 'pino';
import { IS_PUBLIC_KEY } from './auth.constants.js';
import { JwtVerifier } from './jwt-verifier.js';
import { SESSION_REVOCATIONS } from '../tokens.js';
import type { SessionRevocationStore } from '../revocation/revocation.store.js';

/**
 * The shared-lib routes the guard must always let through: the health probes
 * and (M6.9) the Prometheus scrape target. Both live in @bkdash/common, which
 * cannot carry the gateway's `@Public` decorator.
 */
const ALWAYS_PUBLIC = /^\/(health\/(live|ready)|metrics)\/?$/;

/**
 * The global authentication guard (docs/tasks/m1.md M1.7 + M1.8): verifies
 * the `Authorization: Bearer` access token LOCALLY with the auth public key
 * (and the `kid`) and attaches the claims to the request for the route
 * (`request.auth`). Every failure — missing, malformed, expired, bad
 * signature, wrong `kid`/issuer, wrong claims shape — is 401.
 *
 * M1.8 adds the revocation check: a VERIFIED token whose session (or whose
 * whole user) was revoked via `auth.session.revoked` is rejected too, for
 * as long as the revocation keys live (the access-token lifetime). The
 * check runs after verification — only valid tokens can be revoked; the
 * store fails open on a Redis outage (availability first).
 *
 * `@Public` routes skip it, and so do the `/health/live` + `/health/ready`
 * probes (they live in the shared health module, which cannot carry the
 * decorator) and Swagger's own middleware routes (`/docs*`), which never
 * reach a Nest guard at all.
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly verifier: JwtVerifier,
    @Inject(SESSION_REVOCATIONS)
    private readonly revocations: SessionRevocationStore,
    private readonly reflector: Reflector,
    @Optional() @Inject(LOGGER) private readonly logger?: PinoLogger,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (this.isPublic(context)) {
      return true;
    }

    const request = context.switchToHttp().getRequest<Request>();
    if (ALWAYS_PUBLIC.test(request.path)) {
      return true;
    }

    const header = request.headers?.authorization;
    const token =
      typeof header === 'string' && header.startsWith('Bearer ')
        ? header.slice('Bearer '.length).trim()
        : undefined;
    if (!token) {
      throw new UnauthorizedException({
        code: 'missing_token',
        message: 'Missing bearer token',
      });
    }

    try {
      const claims = await this.verifier.verify(token);
      // M1.8: a session revoked while its token is still valid dies HERE —
      // the event consumer wrote the key, this check reads it (both the
      // sid shape and the whole-user shape of the event). Fails open: the
      // store already swallows Redis errors; an unexpected store failure
      // must not take the whole API down either (availability first).
      // Deliberately NO local revocation cache: a short TTL cache would keep
      // a revoked session alive for that window, and the security model
      // favors immediate revocation. One pipelined EXISTS pair on the shared
      // Redis connection is the cost.
      let revoked = false;
      try {
        revoked = await this.revocations.isRevoked(claims.sid, claims.sub);
      } catch (storeError) {
        this.logger?.warn(
          {
            err:
              storeError instanceof Error
                ? storeError.message
                : String(storeError),
          },
          'gateway.auth.revocation_check_failed',
        );
      }
      if (revoked) {
        this.logger?.info(
          { userIdHash: claims.sub.slice(0, 8), sidHash: claims.sid.slice(0, 8) },
          'gateway.auth.revoked_session',
        );
        throw new UnauthorizedException({
          code: 'invalid_token',
          message: 'Session revoked',
        });
      }
      // The decorators and the services downstream read the claims here.
      request.auth = claims;
      return true;
    } catch (error) {
      if (error instanceof UnauthorizedException) {
        throw error; // The deliberate revocation verdict — rethrow as-is.
      }
      // Never leak WHY a token failed beyond the 401 itself; the reason is
      // logged without the token bytes (redacted field `authorization`).
      this.logger?.warn(
        { reason: error instanceof Error ? error.message : String(error) },
        'gateway.auth.rejected',
      );
      throw new UnauthorizedException({
        code: 'invalid_token',
        message: 'Invalid or expired access token',
      });
    }
  }

  private isPublic(context: ExecutionContext): boolean {
    return this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ])!;
  }
}
