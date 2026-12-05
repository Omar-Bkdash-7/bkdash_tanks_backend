import {
  BadRequestException,
  HttpException,
  type CallHandler,
  type ExecutionContext,
} from '@nestjs/common';
import { defer, lastValueFrom, of, throwError } from 'rxjs';
import { beforeEach, describe, expect, it } from 'vitest';
import { idempotencyScope, requestHash } from '@bkdash/idempotency';
import { IdempotencyReplayInterceptor } from './idempotency-replay.interceptor.js';
import {
  MemoryIdempotencyStore,
  replayKey,
  type IdempotencyReplayStore,
} from './idempotency-store.js';

/**
 * The gateway replay guard over the in-process store. The Redis script
 * semantics are proven separately against a real Redis; these tests pin the
 * HTTP behavior: pass-through, replay, the two 409s, release-on-failure and
 * the never-500-after-a-successful-write rule.
 */

class ProbeController {
  create(): void {
    /* the handler is replaced by the CallHandler double */
  }
}

class AuthController {
  refresh(): void {
    /* exempt operation */
  }
}

interface FakeRequest {
  method: string;
  headers: Record<string, string | undefined>;
  path: string;
  body?: unknown;
  auth?: { sub: string };
}

interface FakeResponse {
  statusCode: number;
  statusCalls: number[];
  status(code: number): FakeResponse;
}

function makeContext(options: {
  controller?: new () => unknown;
  handler?: string;
  method?: string;
  key?: string;
  path?: string;
  body?: unknown;
  subject?: string;
}): { context: ExecutionContext; response: FakeResponse } {
  const request: FakeRequest = {
    method: options.method ?? 'POST',
    headers:
      options.key === undefined ? {} : { 'idempotency-key': options.key },
    path: options.path ?? '/v1/probe',
    body: options.body,
    auth: { sub: options.subject ?? 'user-1' },
  };
  const response: FakeResponse = {
    statusCode: 201,
    statusCalls: [],
    status(code: number): FakeResponse {
      this.statusCode = code;
      this.statusCalls.push(code);
      return this;
    },
  };
  const controller = options.controller ?? ProbeController;
  const handlerName = options.handler ?? 'create';
  const handler = (
    controller.prototype as unknown as Record<string, unknown>
  )[handlerName] as Function;
  const context = {
    getType: () => 'http',
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => response,
    }),
    getClass: () => controller,
    getHandler: () => handler,
  } as unknown as ExecutionContext;
  return { context, response };
}

function handler(value: unknown): {
  handle: CallHandler['handle'];
  calls: () => number;
} {
  let calls = 0;
  return {
    handle: () =>
      defer(() => {
        calls += 1;
        return of(value);
      }),
    calls: () => calls,
  };
}

async function refusal(
  promise: Promise<unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HttpException) {
      return {
        status: error.getStatus(),
        body: error.getResponse() as Record<string, unknown>,
      };
    }
    throw error;
  }
  throw new Error('expected the interceptor to refuse the request');
}

describe('IdempotencyReplayInterceptor', () => {
  let store: MemoryIdempotencyStore;
  let interceptor: IdempotencyReplayInterceptor;

  beforeEach(() => {
    store = new MemoryIdempotencyStore();
    interceptor = new IdempotencyReplayInterceptor(store);
  });

  it('passes a request without the header straight through', async () => {
    const { context } = makeContext({});
    const next = handler({ created: true });

    const stream = await interceptor.intercept(context, next);
    await expect(lastValueFrom(stream)).resolves.toEqual({ created: true });
    expect(next.calls()).toBe(1);
  });

  it('does not guard an exempt auth operation, even with a key', async () => {
    const { context } = makeContext({
      controller: AuthController,
      handler: 'refresh',
      key: 'refresh-key-1',
    });
    const next = handler({ tokens: 'first' });

    for (let i = 0; i < 2; i++) {
      const stream = await interceptor.intercept(context, next);
      await expect(lastValueFrom(stream)).resolves.toEqual({ tokens: 'first' });
    }
    expect(next.calls()).toBe(2);
  });

  it('does not guard reads, even with a key', async () => {
    const { context } = makeContext({ method: 'GET', key: 'get-key-1' });
    const next = handler({ items: [] });

    for (let i = 0; i < 2; i++) {
      const stream = await interceptor.intercept(context, next);
      await lastValueFrom(stream);
    }
    expect(next.calls()).toBe(2);
  });

  it('replays the first status and body, and never runs the handler twice', async () => {
    const { context, response } = makeContext({
      key: 'create-key-1',
      body: { b: 2, a: 1 },
    });
    const next = handler({ created: true });

    const first = await interceptor.intercept(context, next);
    await expect(lastValueFrom(first)).resolves.toEqual({ created: true });
    expect(response.statusCode).toBe(201);
    expect(next.calls()).toBe(1);

    const replay = await interceptor.intercept(context, next);
    await expect(lastValueFrom(replay)).resolves.toEqual({ created: true });
    expect(response.statusCode).toBe(201);
    expect(next.calls()).toBe(1);
  });

  it('treats a re-encoded body (different key order) as the same request', async () => {
    const firstContext = makeContext({
      key: 'create-key-2',
      body: { a: 1, b: { d: 4, c: 3 } },
    });
    const next = handler({ created: true });
    await lastValueFrom(await interceptor.intercept(firstContext.context, next));

    const secondContext = makeContext({
      key: 'create-key-2',
      body: { b: { c: 3, d: 4 }, a: 1 },
    });
    const replay = await interceptor.intercept(secondContext.context, next);
    await expect(lastValueFrom(replay)).resolves.toEqual({ created: true });
    expect(next.calls()).toBe(1);
  });

  it('refuses a different body under the same key with 409 key_conflict', async () => {
    const next = handler({ created: true });
    const first = makeContext({ key: 'create-key-3', body: { a: 1 } });
    await lastValueFrom(await interceptor.intercept(first.context, next));

    const second = makeContext({ key: 'create-key-3', body: { a: 2 } });
    const refused = await refusal(
      interceptor.intercept(second.context, next) as Promise<unknown>,
    );
    expect(refused.status).toBe(409);
    expect(refused.body['code']).toBe('key_conflict');
    expect(next.calls()).toBe(1);
  });

  it('refuses a live identical claim with 409 request_in_progress', async () => {
    const key = 'create-key-4';
    const hash = requestHash('POST', '/v1/probe', { a: 1 });
    await store.claim(
      replayKey(idempotencyScope('user-1', '/v1/probe'), key),
      hash,
      60_000,
    );

    const { context } = makeContext({ key, body: { a: 1 } });
    const next = handler({ created: true });
    const refused = await refusal(
      interceptor.intercept(context, next) as Promise<unknown>,
    );
    expect(refused.status).toBe(409);
    expect(refused.body['code']).toBe('request_in_progress');
    expect(next.calls()).toBe(0);
  });

  it('releases the key after a non-2xx answer, so a corrected retry runs', async () => {
    const { context, response } = makeContext({
      key: 'create-key-5',
      body: { a: 1 },
    });
    response.statusCode = 422;
    const first = handler({ refused: true });
    await lastValueFrom(await interceptor.intercept(context, first));

    response.statusCode = 201;
    const second = handler({ created: true });
    await expect(
      lastValueFrom(await interceptor.intercept(context, second)),
    ).resolves.toEqual({ created: true });
    expect(second.calls()).toBe(1);
  });

  it('releases the key when the handler throws, so a retry is possible', async () => {
    const { context } = makeContext({ key: 'create-key-6', body: { a: 1 } });
    const boom = new Error('boom');
    const failing = { handle: () => throwError(() => boom) };
    await expect(
      interceptor.intercept(context, failing).then((stream) =>
        lastValueFrom(stream),
      ),
    ).rejects.toBe(boom);

    const next = handler({ created: true });
    await expect(
      lastValueFrom(await interceptor.intercept(context, next)),
    ).resolves.toEqual({ created: true });
    expect(next.calls()).toBe(1);
  });

  it('rejects a key outside 8–100 characters before touching the store', async () => {
    for (const key of ['short', 'k'.repeat(101)]) {
      const { context } = makeContext({ key });
      const next = handler({ created: true });
      const refused = await refusal(
        interceptor.intercept(context, next) as Promise<unknown>,
      );
      expect(refused.status).toBe(400);
      expect(refused.body['code']).toBe('header_validation');
      expect(next.calls()).toBe(0);
    }
  });

  it('scopes the key by user and concrete path', async () => {
    const next = handler({ created: true });
    const first = makeContext({
      key: 'shared-key-1',
      path: '/v1/probe/one',
      body: { a: 1 },
    });
    const second = makeContext({
      key: 'shared-key-1',
      path: '/v1/probe/two',
      body: { a: 1 },
    });
    const third = makeContext({
      key: 'shared-key-1',
      path: '/v1/probe/one',
      body: { a: 1 },
      subject: 'user-2',
    });
    for (const context of [first, second, third]) {
      await lastValueFrom(await interceptor.intercept(context.context, next));
    }
    expect(next.calls()).toBe(3);
  });

  it('fails closed with 503 when the store is unavailable', async () => {
    const broken: IdempotencyReplayStore = {
      claim: () => Promise.reject(new Error('redis down')),
      read: () => Promise.reject(new Error('redis down')),
      complete: () => Promise.reject(new Error('redis down')),
      discard: () => Promise.resolve(),
    };
    const failing = new IdempotencyReplayInterceptor(broken);
    const { context } = makeContext({ key: 'create-key-7' });
    const next = handler({ created: true });
    const refused = await refusal(
      failing.intercept(context, next) as Promise<unknown>,
    );
    expect(refused.status).toBe(503);
    expect(refused.body['code']).toBe('service_unavailable');
    expect(next.calls()).toBe(0);
  });

  it('returns a successful answer even if completing the claim fails', async () => {
    const partial: IdempotencyReplayStore = {
      claim: store.claim.bind(store),
      read: store.read.bind(store),
      complete: () => Promise.reject(new Error('redis down')),
      discard: store.discard.bind(store),
    };
    const guarded = new IdempotencyReplayInterceptor(partial);
    const { context } = makeContext({ key: 'create-key-8', body: { a: 1 } });
    const next = handler({ created: true });

    await expect(
      lastValueFrom(await guarded.intercept(context, next)),
    ).resolves.toEqual({ created: true });
    expect(next.calls()).toBe(1);

    // The claim is still IN_PROGRESS: a retry is refused instead of writing
    // a second document.
    const retry = handler({ created: true });
    const refused = await refusal(
      guarded.intercept(context, retry) as Promise<unknown>,
    );
    expect(refused.status).toBe(409);
    expect(refused.body['code']).toBe('request_in_progress');
    expect(retry.calls()).toBe(0);
  });

  it('preserves an empty-array body through the JSON replay', async () => {
    const { context } = makeContext({ key: 'create-key-9', body: {} });
    const next = handler([]);
    await lastValueFrom(await interceptor.intercept(context, next));
    const replay = await interceptor.intercept(context, next);
    await expect(lastValueFrom(replay)).resolves.toEqual([]);
    expect(next.calls()).toBe(1);
  });

  it('passes through when no verified subject is attached', async () => {
    const { context } = makeContext({ key: 'create-key-10' });
    (context.switchToHttp().getRequest() as FakeRequest).auth = undefined;
    const next = handler({ created: true });
    for (let i = 0; i < 2; i++) {
      await lastValueFrom(await interceptor.intercept(context, next));
    }
    expect(next.calls()).toBe(2);
  });

  it('rejects a blank header as absent, never as a claim', async () => {
    const { context } = makeContext({ key: '   ' });
    const next = handler({ created: true });
    await lastValueFrom(await interceptor.intercept(context, next));
    expect(next.calls()).toBe(1);
  });

  it('is a BadRequestException for a malformed key, not a 500', async () => {
    const { context } = makeContext({ key: 'short' });
    const next = handler({ created: true });
    await expect(
      interceptor.intercept(context, next),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
