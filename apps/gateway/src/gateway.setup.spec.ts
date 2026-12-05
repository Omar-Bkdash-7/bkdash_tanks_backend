import { afterEach, describe, expect, it } from 'vitest';
import { applyContractConventions } from './gateway.setup.js';
import type { OpenAPIObject } from '@nestjs/swagger';

/**
 * `servers` is deployment metadata from configuration (P0.1), not whichever
 * host happened to run the generator. These tests pin the three forms of that
 * configuration, because a contract that silently names a laptop in production
 * is a client bug that only shows up on a device.
 */

/** A minimal document: `applyContractConventions` only needs `paths`. */
function document(): OpenAPIObject {
  return {
    openapi: '3.0.0',
    info: { title: 'test', version: '1.0.0' },
    paths: { '/v1/orders': { get: { responses: { '200': { description: 'ok' } } } } },
  } as unknown as OpenAPIObject;
}

function serversWith(env: { urls?: string; url?: string }) {
  delete process.env['GATEWAY_PUBLIC_URLS'];
  delete process.env['GATEWAY_PUBLIC_URL'];
  if (env.urls !== undefined) process.env['GATEWAY_PUBLIC_URLS'] = env.urls;
  if (env.url !== undefined) process.env['GATEWAY_PUBLIC_URL'] = env.url;

  const doc = document();
  applyContractConventions(doc);
  return doc.servers ?? [];
}

afterEach(() => {
  delete process.env['GATEWAY_PUBLIC_URLS'];
  delete process.env['GATEWAY_PUBLIC_URL'];
});

describe('applyContractConventions servers', () => {
  it('lists every configured environment, in order', () => {
    const servers = serversWith({
      urls: 'https://api.example.org|Production, https://staging.api.example.org|Staging',
    });
    expect(servers.map((server) => server.url)).toEqual([
      'https://api.example.org',
      'https://staging.api.example.org',
    ]);
    expect(servers.map((server) => server.description)).toEqual(['Production', 'Staging']);
  });

  it('keeps the whole description when it contains a pipe', () => {
    const servers = serversWith({ urls: 'https://api.example.org|Primary | EU' });
    expect(servers[0]?.description).toBe('Primary|EU');
  });

  it('strips a trailing slash from every origin', () => {
    const servers = serversWith({ urls: 'https://api.example.org/' });
    expect(servers[0]?.url).toBe('https://api.example.org');
  });

  it('supports the single-origin form', () => {
    const servers = serversWith({ url: 'https://api.example.org' });
    expect(servers).toHaveLength(1);
    expect(servers[0]?.url).toBe('https://api.example.org');
  });

  it('falls back to the local origin and says so', () => {
    const servers = serversWith({});
    expect(servers).toHaveLength(1);
    expect(servers[0]?.url).toBe('http://localhost:3000');
    expect(servers[0]?.description).toMatch(/local development/);
  });

  it('ignores an empty configured list', () => {
    const servers = serversWith({ urls: ' , ' });
    expect(servers[0]?.url).toBe('http://localhost:3000');
  });
});

/**
 * The `Idempotency-Key` convention is generated from the same policy the
 * runtime guard reads: every mutation gets the header, the reasoned exemptions
 * stay bare, and a route that already declares the header keeps its own
 * `required` flag and wording.
 */
describe('applyContractConventions Idempotency-Key', () => {
  function mutationDocument(options: {
    operationId: string;
    method?: string;
    operationParameters?: unknown[];
    pathParameters?: unknown[];
  }): OpenAPIObject {
    const operation = {
      operationId: options.operationId,
      responses: { '200': { description: 'ok' } },
      ...(options.operationParameters === undefined
        ? {}
        : { parameters: options.operationParameters }),
    };
    return {
      openapi: '3.0.0',
      info: { title: 'test', version: '1.0.0' },
      paths: {
        '/v1/probe': {
          [options.method ?? 'post']: operation,
          ...(options.pathParameters === undefined
            ? {}
            : { parameters: options.pathParameters }),
        },
      },
    } as unknown as OpenAPIObject;
  }

  function parametersOf(doc: OpenAPIObject): Array<Record<string, unknown>> {
    return (doc.paths['/v1/probe']?.post?.parameters ??
      []) as unknown as Array<Record<string, unknown>>;
  }

  it('adds the optional header to a mutation that does not declare one', () => {
    const doc = mutationDocument({ operationId: 'ItemsController_create' });
    applyContractConventions(doc);
    expect(parametersOf(doc)).toMatchObject([
      {
        name: 'Idempotency-Key',
        in: 'header',
        required: false,
        schema: { type: 'string', minLength: 8, maxLength: 100 },
      },
    ]);
  });

  it('keeps a hand-written header and its required flag', () => {
    const doc = mutationDocument({
      operationId: 'InvoicesController_confirm',
      operationParameters: [
        { name: 'Idempotency-Key', in: 'header', required: true },
      ],
    });
    applyContractConventions(doc);
    expect(parametersOf(doc)).toHaveLength(1);
    expect(parametersOf(doc)[0]).toMatchObject({ required: true });
  });

  it('sees a path-level header and does not add a second one', () => {
    const doc = mutationDocument({
      operationId: 'ItemsController_create',
      pathParameters: [{ name: 'Idempotency-Key', in: 'header' }],
    });
    applyContractConventions(doc);
    expect(parametersOf(doc)).toHaveLength(0);
  });

  it('does not add the header to a reasoned exemption', () => {
    const doc = mutationDocument({ operationId: 'AuthController_refresh' });
    applyContractConventions(doc);
    expect(parametersOf(doc)).toHaveLength(0);
  });

  it('does not add the header to a read', () => {
    const doc = mutationDocument({
      operationId: 'ItemsController_list',
      method: 'get',
    });
    applyContractConventions(doc);
    expect(doc.paths['/v1/probe']?.get?.parameters ?? []).toHaveLength(0);
  });

  it('covers every mutating verb, not only POST', () => {
    for (const method of ['post', 'put', 'patch', 'delete']) {
      const doc = mutationDocument({
        operationId: 'ItemsController_update',
        method,
      });
      applyContractConventions(doc);
      const item = doc.paths['/v1/probe'] as unknown as
        | Record<string, { parameters?: unknown[] }>
        | undefined;
      expect(item?.[method]?.parameters ?? []).toHaveLength(1);
    }
  });
});
