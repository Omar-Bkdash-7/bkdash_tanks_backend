import {
  BadRequestException,
  Inject,
  Injectable,
  Optional,
  ServiceUnavailableException,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { lastValueFrom, of } from 'rxjs';
import type { Observable } from 'rxjs';
import type { Request, Response } from 'express';
import {
  IDEMPOTENCY_KEY_MAX,
  idempotencyScope,
  requestHash,
} from '@bkdash/idempotency';
import { LOGGER } from '@bkdash/common';
import type { Logger as PinoLogger } from 'pino';
import {
  IDEMPOTENCY_KEY_HEADER,
  IDEMPOTENCY_KEY_MIN,
} from './idempotency-key.js';
import {
  IDEMPOTENT_METHODS,
  isIdempotencyGuarded,
} from './idempotency-policy.js';
import {
  IDEMPOTENCY_REPLAY_TTL_MS,
  replayKey,
  type IdempotencyReplayStore,
} from './idempotency-store.js';
import { throwRefusal } from './refusals.js';
import { IDEMPOTENCY_STORE } from '../tokens.js';

/**
 * The gateway-wide `Idempotency-Key` replay guard (P0.1 / ADR-088).
 *
 * It runs after the auth guards (so `request.auth` is the verified subject)
 * and before the pipes and handler. A request without the header passes
 * through untouched; a request with one on a guarded mutation:
 *
 * - claims `(user, path, key)` atomically, runs the handler, and stores the
 *   real status and body on a 2xx;
 * - replays that status and body when the same key arrives with the same
 *   canonical request hash;
 * - refuses `409 key_conflict` for a different body and `409
 *   request_in_progress` while the first request is still running;
 * - releases the claim on a non-2xx answer or a thrown handler, so a client
 *   can fix the request and retry the same key.
 *
 * The scope is the user + the CONCRETE path (the `id` in the path is part of
 * it): reusing a key for another document is not a conflict, exactly as the
 * shared table's scope is "userId + route path". The hash is the shared
 * canonical `sha256(method, path, body)`, so key order and a re-encoded body
 * never produce a false conflict.
 *
 * Money documents keep their service-side claim as well (ADR-045/048/049):
 * this guard is transport-time and cannot make the business effect commit
 * atomically with the replay record. The service claim remains the stronger
 * guarantee where the money moves.
 */
@Injectable()
export class IdempotencyReplayInterceptor implements NestInterceptor {
  constructor(
    @Inject(IDEMPOTENCY_STORE)
    private readonly store: IdempotencyReplayStore,
    @Optional() @Inject(LOGGER) private readonly logger?: PinoLogger,
  ) {}

  async intercept(
    context: ExecutionContext,
    next: CallHandler,
  ): Promise<Observable<unknown>> {
    if (context.getType() !== 'http') {
      return next.handle();
    }

    const http = context.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();

    const method = String(request.method ?? '').toUpperCase();
    if (!IDEMPOTENT_METHODS.has(method)) {
      return next.handle();
    }
    const operationId = operationIdOf(context);
    if (!isIdempotencyGuarded(operationId)) {
      return next.handle();
    }

    const key = keyOf(request);
    if (key === null) {
      return next.handle();
    }
    if (key.length < IDEMPOTENCY_KEY_MIN || key.length > IDEMPOTENCY_KEY_MAX) {
      throw new BadRequestException({
        code: 'header_validation',
        message: `an ${IDEMPOTENCY_KEY_HEADER} header must be ${String(IDEMPOTENCY_KEY_MIN)} to ${String(IDEMPOTENCY_KEY_MAX)} characters`,
      });
    }

    // The auth guards run first for every guarded route. If a host mounts
    // this interceptor without them, do not invent a shared "anonymous"
    // scope: two callers could then replay each other's answer.
    const subject = request.auth?.sub;
    if (subject === undefined || subject === '') {
      return next.handle();
    }

    const route = routePathOf(request);
    const storeKey = replayKey(idempotencyScope(subject, route), key);
    const hash = requestHash(method, route, request.body);

    for (let attempt = 0; attempt < 3; attempt++) {
      if (await this.claim(storeKey, hash, operationId)) {
        return this.execute(response, next, storeKey, hash, operationId);
      }
      // The key is live. A null read means it expired between the failed
      // claim and the read ("expired counts as absent") — take it over.
      const record = await this.read(storeKey, operationId);
      if (record === null) {
        continue;
      }
      if (record.requestHash !== hash) {
        throwRefusal('key_conflict');
      }
      if (record.status === 'IN_PROGRESS') {
        throwRefusal('request_in_progress');
      }
      // The first answer, replayed verbatim. The correlation id is the
      // CURRENT request's (set by the middleware), never the stored one.
      response.status(record.responseCode ?? 200);
      return of(parseBody(record.responseBody));
    }
    throwRefusal('request_in_progress');
  }

  /** The owned claim: run the handler, then complete or release it. */
  private async execute(
    response: Response,
    next: CallHandler,
    storeKey: string,
    hash: string,
    operationId: string,
  ): Promise<Observable<unknown>> {
    let value: unknown;
    try {
      value = await lastValueFrom(next.handle(), { defaultValue: undefined });
    } catch (error) {
      // The handler threw: release the claim so a retry with the same key
      // is a new attempt, not a permanent 409. The domain error wins.
      await this.release(storeKey, hash, operationId);
      throw error;
    }

    const code =
      typeof response.statusCode === 'number' &&
      Number.isInteger(response.statusCode)
        ? response.statusCode
        : 200;

    if (code >= 200 && code < 300) {
      try {
        const recorded = await this.store.complete(
          storeKey,
          hash,
          code,
          JSON.stringify(value ?? null),
        );
        if (!recorded) {
          this.logger?.warn(
            { operationId },
            'gateway.idempotency.claim_lost',
          );
        }
      } catch (error) {
        // The business write already happened. Returning its answer is
        // safer than a 5xx that invites a retry: the claim stays
        // IN_PROGRESS, so a retry is refused (409 request_in_progress)
        // instead of executing the write a second time.
        this.logger?.error(
          { operationId, err: messageOf(error) },
          'gateway.idempotency.complete_failed',
        );
      }
    } else {
      // A non-2xx result deletes the key so the client can retry
      // (16-libs.md); the response still flows out as-is.
      await this.release(storeKey, hash, operationId);
    }
    return of(value);
  }

  private async claim(
    key: string,
    hash: string,
    operationId: string,
  ): Promise<boolean> {
    try {
      return await this.store.claim(key, hash, IDEMPOTENCY_REPLAY_TTL_MS);
    } catch (error) {
      throw this.unavailable(operationId, error);
    }
  }

  private async read(
    key: string,
    operationId: string,
  ): Promise<Awaited<ReturnType<IdempotencyReplayStore['read']>>> {
    try {
      return await this.store.read(key);
    } catch (error) {
      throw this.unavailable(operationId, error);
    }
  }

  private async release(
    key: string,
    hash: string,
    operationId: string,
  ): Promise<void> {
    try {
      await this.store.discard(key, hash);
    } catch (error) {
      // A stranded claim expires with the TTL; it must not replace the
      // handler's own refusal or a successful answer.
      this.logger?.warn(
        { operationId, err: messageOf(error) },
        'gateway.idempotency.discard_failed',
      );
    }
  }

  private unavailable(operationId: string, error: unknown): Error {
    this.logger?.error(
      { operationId, err: messageOf(error) },
      'gateway.idempotency.store_unavailable',
    );
    return new ServiceUnavailableException({
      code: 'service_unavailable',
      message:
        'The idempotency store is unavailable; retry the same request shortly.',
    });
  }
}

/** Swagger's operation id: `<ControllerClass>_<handlerMethod>`. */
function operationIdOf(context: ExecutionContext): string {
  return `${context.getClass().name}_${context.getHandler().name}`;
}

/** The `Idempotency-Key` header value, or null when absent/empty. */
function keyOf(request: Request): string | null {
  const raw = request.headers[IDEMPOTENCY_KEY_HEADER.toLowerCase()];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return null;
  const key = value.trim();
  return key === '' ? null : key;
}

/** The route path (URL minus the query string), as the idempotency scope. */
function routePathOf(request: Request): string {
  if (typeof request.path === 'string' && request.path !== '') {
    return request.path;
  }
  const url = typeof request.url === 'string' ? request.url : '';
  return url.split('?')[0] ?? '';
}

/** The stored JSON text back to the value Nest serializes again. */
function parseBody(raw: string | null): unknown {
  return raw === null ? null : JSON.parse(raw);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
