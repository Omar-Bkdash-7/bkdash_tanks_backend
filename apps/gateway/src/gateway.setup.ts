import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type {
  ComponentsObject,
  OpenAPIObject,
  OperationObject,
  ResponseObject,
  SchemaObject,
} from '@nestjs/swagger';
import helmet from 'helmet';
import { json, urlencoded } from 'express';
import type { GatewayCorsConfig } from './auth/gateway-auth.config.js';
import { namedSchemas } from './http/api-schema.js';
import {
  documentsIdempotencyHeader,
  idempotencyHeader,
  isIdempotencyGuarded,
} from './http/idempotency-policy.js';

/**
 * The contract version in `docs/openapi/openapi.json` (`info.version`). It is
 * the CONTRACT version, not the application release: breaking changes inside
 * `/v1` are not released; they require `/v2` (docs/api/openapi.md).
 */
export const CONTRACT_VERSION = '1.0.0';

/** The HTTP verbs a path item can carry (the document's own operations). */
const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

/**
 * The shared error envelope, registered ONCE in
 * `components.schemas.ErrorEnvelope` so every documented failure of every
 * operation references one model (docs/api/openapi.md "Error envelope"). A
 * generated Dart client gets a single `ErrorEnvelope` class, not one inline
 * copy per status (P0.1).
 */
const ERROR_ENVELOPE_SCHEMA = {
  type: 'object',
  required: ['code', 'message', 'correlationId'],
  properties: {
    code: {
      type: 'string',
      example: 'insufficient_stock',
      description:
        'The stable machine key to branch on. See docs/openapi/error-codes.json.',
    },
    message: {
      type: 'string',
      example: 'Insufficient stock',
      description: 'English human-readable text, for logs and support.',
    },
    details: {
      type: 'object',
      additionalProperties: true,
      description:
        'Optional, code-specific. For a validation failure: one entry per field, ' +
        '{ path (dotted), code, message } — `code` is a catalogued field code.',
      example: {
        issues: [
          {
            path: 'lines.0.quantity',
            code: 'too_small',
            message: 'Too small: expected string to have >=1 characters',
          },
        ],
      },
    },
    correlationId: {
      type: 'string',
      example: '018f0000-0000-7cc2-9d3e-00000000c001',
      description: 'Ties the response to the server logs; quote it in a bug report.',
    },
  },
};

/**
 * The deployment(s) this document describes, from configuration (P0.1).
 *
 * `GATEWAY_PUBLIC_URLS` lists every environment this contract is published
 * for, comma separated, each entry `url` or `url|description` — the
 * production, staging and local origins explicitly, instead of whichever host
 * happened to run the generator. `GATEWAY_PUBLIC_URL` stays supported as the
 * single-origin form. With neither set, the document names the local origin
 * and says so, which is the truth for a laptop run.
 *
 * The `/v1` prefix is part of every path, so a server URL never carries it.
 */
function serversOf(): { url: string; description: string }[] {
  const normalize = (url: string): string => url.trim().replace(/\/+$/, '');

  const listed = process.env['GATEWAY_PUBLIC_URLS']?.trim() ?? '';
  const entries = listed
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
    .map((entry) => {
      const [url, ...rest] = entry.split('|').map((part) => part.trim());
      const description = rest.join('|');
      return {
        url: normalize(url ?? ''),
        description:
          description === ''
            ? 'A deployment serving this document; paths already include /v1.'
            : description,
      };
    })
    .filter((entry) => entry.url !== '');
  if (entries.length > 0) return entries;

  const single = process.env['GATEWAY_PUBLIC_URL']?.trim();
  if (single !== undefined && single !== '') {
    return [
      {
        url: normalize(single),
        description:
          'The deployment that generated this document (GATEWAY_PUBLIC_URL); ' +
          'paths already include /v1.',
      },
    ];
  }

  return [
    {
      url: 'http://localhost:3000',
      description:
        'The local development origin: this document was generated without ' +
        'GATEWAY_PUBLIC_URL(S). Paths already include /v1.',
    },
  ];
}

/** One documented failure: the shared envelope, no inline duplicate. */
function failure(description: string): ResponseObject {
  return {
    description,
    content: {
      'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
    },
  };
}

/**
 * Applies the conventions that hold for EVERY operation of the contract, so a
 * route cannot ship without them (P0.1):
 *
 * - `servers` names the deployment;
 * - `components.schemas.ErrorEnvelope` is registered once;
 * - every operation documents its plausible failures — 400 (schema), 401/403
 *   (only when secured), 404 (only when the path addresses one resource),
 *   409/422 (only for mutations), and 429/500/503 for all. A hand-written
 *   response for a status is never overwritten: the route's own wording wins.
 * - every mutation documents `Idempotency-Key`, except the explicitly
 *   reasoned exemptions of `idempotency-policy.ts` (auth/session and the
 *   read-only stock-availability POST). A route that already declares the
 *   header keeps its own `required` flag and wording.
 *
 * The set is deliberately the same everywhere instead of being tuned per
 * route: a client's error mapping should not depend on remembering which
 * endpoint validates a body. Absence of 409 on a GET is the only real signal,
 * and it is true by construction.
 */
export function applyContractConventions(document: OpenAPIObject): void {
  document.servers = serversOf();
  document.components ??= {};
  document.components.schemas ??= {};
  document.components.schemas['ErrorEnvelope'] = ERROR_ENVELOPE_SCHEMA;
  // The `@bkdash/contracts` exports every route shares, named once (P0.1).
  for (const [name, schema] of namedSchemas()) {
    document.components.schemas[name] ??= schema;
  }
  hoistInlineSchemas(document);

  for (const [path, item] of Object.entries(document.paths)) {
    const addressesOne = /\{[^}]+\}/.test(path);
    const pathParameters = item.parameters as ReadonlyArray<unknown> | undefined;
    for (const method of METHODS) {
      const operation: OperationObject | undefined = item[method];
      if (operation === undefined) continue;

      const responses = operation.responses;
      const secured = (operation.security ?? []).length > 0;
      if (
        method !== 'get' &&
        isIdempotencyGuarded(operation.operationId ?? '') &&
        !documentsIdempotencyHeader(operation.parameters) &&
        !documentsIdempotencyHeader(pathParameters)
      ) {
        operation.parameters = [
          ...(operation.parameters ?? []),
          idempotencyHeader(false),
        ];
      }
      const add = (status: string, description: string): void => {
        if (responses[status] === undefined) {
          responses[status] = failure(description);
        }
      };

      add('400', 'Body, query, path or header failed schema validation');
      if (secured) {
        add('401', 'Missing, invalid or revoked access token');
        // A claim narrower than the route's permission (e.g. a manual price
        // without sales:override-price) is a 403 even when the route itself
        // needs none.
        add('403', 'The caller lacks a required permission or claim');
      }
      if (addressesOne) {
        add('404', 'No matching resource (a foreign id is 404, never 403)');
      }
      if (method !== 'get') {
        add('409', 'The request clashes with the stored state, version or idempotency key');
        add('422', 'The request was well formed but a business rule refused it');
      }
      add('429', 'Rate limited; retry after the window');
      add('500', 'An internal error occurred');
      add('503', 'A dependent service did not answer');
    }
  }
}

/**
 * The remaining inline request and response schemas, moved into
 * `components.schemas` (P0.1).
 *
 * A schema exported by `@bkdash/contracts` is already named (above). The rest
 * are a route's own composition — a shared schema with fields omitted or
 * extended for that one body — and an inline copy names nothing: the generated
 * client would get one anonymous class per endpoint. The name is the route's
 * semantic `operationId` plus the role (`_request`/`_response`), and two routes
 * with an identical shape share the FIRST name, so the same snapshot does not
 * become one component per route.
 */
export function hoistInlineSchemas(document: OpenAPIObject): void {
  const components = document.components as ComponentsObject;
  const schemas = components.schemas as Record<string, SchemaObject>;
  const byShape = new Map<string, string>();
  const used = new Set(Object.keys(schemas));

  const shapeOf = (schema: SchemaObject): string =>
    JSON.stringify(schema, (_key, value: unknown) =>
      value !== null && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(
            Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
              a < b ? -1 : 1,
            ),
          )
        : value,
    );

  const hoist = (schema: SchemaObject | undefined, baseName: string): void => {
    if (schema === undefined) return;
    const node = schema as SchemaObject & { $ref?: string };
    if (typeof node.$ref === 'string') return;
    const shape = shapeOf(schema);
    const shared = byShape.get(shape);
    if (shared !== undefined) {
      const target = schema as Record<string, unknown>;
      for (const key of Object.keys(target)) delete target[key];
      target['$ref'] = `#/components/schemas/${shared}`;
      return;
    }
    let name = baseName;
    for (let index = 2; used.has(name); index += 1) name = `${baseName}_${index}`;
    used.add(name);
    byShape.set(shape, name);
    // The component keeps the shape; the operation keeps only the reference.
    schemas[name] = { ...schema };
    const target = schema as Record<string, unknown>;
    for (const key of Object.keys(target)) delete target[key];
    target['$ref'] = `#/components/schemas/${name}`;
  };

  for (const path of Object.keys(document.paths).sort()) {
    const item = document.paths[path];
    for (const method of METHODS) {
      const operation: OperationObject | undefined = item[method];
      if (operation === undefined) continue;
      const baseName = operation.operationId ?? `${path.replace(/[^A-Za-z0-9]+/g, '_')}_${method}`;
      const request = operation.requestBody as
        | { content?: Record<string, { schema?: SchemaObject }> }
        | undefined;
      hoist(request?.content?.['application/json']?.schema, `${baseName}_request`);
      for (const [status, response] of Object.entries(operation.responses)) {
        const body = response as { content?: Record<string, { schema?: SchemaObject }> };
        // A success answer is THE answer; a documented failure of this route
        // keeps its status in the name, so two failures never collide.
        const name = status.startsWith('2')
          ? `${baseName}_response`
          : `${baseName}_${status}`;
        hoist(body.content?.['application/json']?.schema, name);
      }
    }
  }
}

/**
 * Builds the OpenAPI document from the routes the gateway actually
 * registered, then applies the contract-wide conventions above.
 * `scripts/openapi` (the `npm run openapi:generate` entry point) writes it to
 * `docs/openapi/openapi.json`, so the contract cannot drift from the code it
 * documents.
 */
export function buildOpenApiDocument(app: INestApplication) {
  const document = SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('bkdash API — /v1 contract')
      .setDescription(
        'The public REST contract for the Flutter app, generated from the ' +
          'gateway routes. See docs/api/openapi.md for the money conventions, ' +
          'pagination, sorting, filtering, the error-code catalog, the ' +
          'x-permission extension, and the versioning and deprecation policy. ' +
          'Start with GET /v1/config and GET /v1/me.',
      )
      .setVersion(CONTRACT_VERSION)
      .setLicense('UNLICENSED', 'https://github.com/Omar-Bkdash-7/bkdash_tanks_backend')
      .addBearerAuth(
        { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        'authAccessToken',
      )
      .build(),
  );
  applyContractConventions(document);
  return document;
}

const API_PREFIX = 'v1';

/**
 * Image uploads travel as base64 JSON (at most ~7 MB for a 5 MiB image) and
 * are the only routes that need a body ceiling anywhere near that size.
 * Every other route keeps a small limit so an anonymous caller cannot make
 * the gateway buffer and parse megabytes before the guards and throttler run.
 */
const IMAGE_UPLOAD_PATHS = [
  `/${API_PREFIX}/items/images`,
  `/${API_PREFIX}/categories/images`,
];
const IMAGE_UPLOAD_BODY_LIMIT = '8mb';
const DEFAULT_BODY_LIMIT = '256kb';

/** The HTTP-surface options the runtime environment supplies. */
export interface GatewayHttpOptions {
  /**
   * Number of trusted reverse-proxy hops in front of the gateway: 0 (the
   * default) ignores `X-Forwarded-For` because direct clients could spoof it;
   * the Kubernetes deployment sets 1 for Envoy Gateway, the public ingress.
   */
  trustProxyHops?: number;
}

/**
 * The gateway's HTTP surface (docs/tasks/m1.md M1.7), applied by main.ts
 * AND by the tests so they exercise exactly the production wiring:
 *
 * - `trust proxy` for the configured reverse-proxy hop count, so per-IP rate
 *   limits and audit rows see the client behind Envoy, not the proxy pod;
 * - `helmet` security headers on every response (including parser errors);
 * - the CONFIGURABLE CORS policy from the environment (empty = disabled);
 * - an 8 MB JSON limit ONLY on the two image-upload routes and a small
 *   default everywhere else;
 * - the global path prefix `/v1` for every API route — the health probes
 *   (`/health/live`, `/health/ready`) are excluded: Kubernetes and the
 *   container HEALTHCHECK speak to them unprefixed;
 * - Swagger/OpenAPI at `/docs` (UI) and `/docs-json` (the schema).
 */
export function configureGatewayApp(
  app: INestApplication,
  cors: GatewayCorsConfig,
  options: GatewayHttpOptions = {},
): void {
  const expressApp = app as NestExpressApplication;
  const trustProxyHops = options.trustProxyHops ?? 0;
  if (trustProxyHops > 0) {
    expressApp.set('trust proxy', trustProxyHops);
  }

  // Helmet and CORS first so even a body-parser rejection (413) carries the
  // security headers and, for an allowed browser origin, the CORS header.
  app.use(helmet());
  if (cors.enabled) {
    app.enableCors({ origin: cors.origins });
  }

  // The route-scoped large parser must come BEFORE the small global one:
  // body-parser skips a request whose body was already parsed. Everything
  // else — including the public OTP and register routes — is capped at
  // 256 KB before authentication, throttling or validation runs.
  expressApp.use(IMAGE_UPLOAD_PATHS, json({ limit: IMAGE_UPLOAD_BODY_LIMIT }));
  expressApp.use(json({ limit: DEFAULT_BODY_LIMIT }));
  expressApp.use(urlencoded({ limit: DEFAULT_BODY_LIMIT, extended: true }));

  app.setGlobalPrefix(API_PREFIX, {
    // `/metrics` is the M6.9 scrape endpoint: it lives outside the versioned
    // API surface, exactly like the probes.
    exclude: ['health/live', 'health/ready', 'metrics'],
  });

  const document = buildOpenApiDocument(app);
  SwaggerModule.setup('docs', app, document);
}
