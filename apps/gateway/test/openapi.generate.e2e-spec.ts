/**
 * Regenerates the frozen /v1 contract (docs/tasks/m7.md M7.6).
 *
 * Node cannot import the Nest app directly (the sources are TypeScript with
 * `.js` specifiers), so the generator is a spec Vitest runs: it boots the
 * gateway with in-process stores (no Redis, no broker), builds the document
 * through the SAME function `/docs` uses, and writes it to OPENAPI_OUT.
 *
 * Skipped unless OPENAPI_OUT is set, so a normal `npm run test:e2e` run does
 * not rewrite the contract.
 */

import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Test } from '@nestjs/testing';
import { ThrottlerStorageService } from '@nestjs/throttler';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import * as contracts from '@bkdash/contracts';
import { createLogger, type AppConfig } from '@bkdash/common';
import { collectRouteMeta, collectRouteSchemas } from '../../../scripts/openapi-route-schemas.mjs';
import { AppModule } from '../src/app.module.js';
import {
  componentNameFor,
  hoistInlineModels,
  inlineModelOperations,
  operationNameFor,
  pruneUnusedSchemas,
  unresolvedRefs,
  untypedParameters,
  type DocumentLike,
  type OperationModels,
} from '../src/openapi-components.js';
import { loadGatewayAuthConfig } from '../src/auth/gateway-auth.config.js';
import { loadGatewayRuntimeConfig } from '../src/gateway-runtime.config.js';
import { buildOpenApiDocument, configureGatewayApp } from '../src/gateway.setup.js';
import {
  IDEMPOTENCY_EXEMPTIONS,
  documentsIdempotencyHeader,
  idempotencyExemption,
} from '../src/http/idempotency-policy.js';
import { InMemoryRevocationStore } from '../src/revocation/revocation.store.js';
import type { INestApplication } from '@nestjs/common';
import type { OperationObject } from '@nestjs/swagger';

const OUTPUT = process.env['OPENAPI_OUT'];
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * The HTTP body a gateway route answers is the validated service reply MINUS
 * its `ok` discriminator (every controller strips it). This turns the RPC
 * success schema into the response schema: pick the `ok: true` branch of a
 * union, then drop `ok` from `properties`/`required`.
 *
 * Returns undefined for a shape it cannot reduce safely — a missing model is
 * better than a wrong one for the generated client.
 */
function successShape(schema: Record<string, unknown>): Record<string, unknown> | undefined {
  const branches = Array.isArray(schema['anyOf'])
    ? (schema['anyOf'] as Record<string, unknown>[])
    : Array.isArray(schema['oneOf'])
      ? (schema['oneOf'] as Record<string, unknown>[])
      : undefined;

  /** zod emits `const: true` or `enum: [true]` depending on the literal. */
  const isOkTrue = (node: Record<string, unknown> | undefined): boolean =>
    node?.['const'] === true ||
    (Array.isArray(node?.['enum']) &&
      (node['enum'] as unknown[]).length === 1 &&
      (node['enum'] as unknown[])[0] === true);

  let root = schema;
  if (branches !== undefined) {
    const success = branches.filter((branch) => {
      const ok = (branch['properties'] as Record<string, unknown> | undefined)?.['ok'] as
        Record<string, unknown> | undefined;
      return ok !== undefined && isOkTrue(ok);
    });
    if (success.length !== 1) return undefined;
    root = success[0] as Record<string, unknown>;
  }

  const properties = root['properties'] as Record<string, unknown> | undefined;
  if (properties === undefined || properties['ok'] === undefined) return root;

  const { ok: _ok, ...rest } = properties;
  const next: Record<string, unknown> = { ...root, properties: rest };
  if (Array.isArray(root['required'])) {
    const required = (root['required'] as string[]).filter((name) => name !== 'ok');
    if (required.length > 0) next['required'] = required;
    else delete next['required'];
  }
  return next;
}

/** The response content for one operation, when the route's schema is known. */
type RouteSchemas = Map<
  string,
  {
    schema?: string;
    returned: { keys: string[]; spread: boolean } | null;
    body?: {
      schema?: string;
      omit?: string[];
      pick?: string[];
      partial?: boolean;
      unresolved?: string;
    };
  }
>;

/**
 * The response content for one operation, when it can be derived safely.
 * A route that reshapes its reply (renames or drops fields) is SKIPPED and
 * reported: its HTTP body is not the service schema minus `ok`, so it needs
 * an explicit `@ApiResponse`.
 */
function responseContentFor(
  operationId: string | undefined,
  routeSchemas: RouteSchemas,
): { content?: { schema: Record<string, unknown> }; skip?: string; name?: string } {
  if (operationId === undefined) return { skip: 'no operationId' };
  const entry = routeSchemas.get(operationId);
  if (entry?.schema === undefined) {
    return { skip: 'no response schema on the handler' };
  }

  const exported = (contracts as Record<string, unknown>)[entry.schema];
  if (exported === undefined) return { skip: `unknown export ${entry.schema}` };

  // The component name comes from the contract export, so the same DTO is one
  // named schema in every operation that answers with it (P0.1).
  const name = componentNameFor(entry.schema, 'response');

  const json = z.toJSONSchema(exported as z.ZodType, {
    io: 'output',
    target: 'openapi-3.0',
  }) as Record<string, unknown>;
  const shape = successShape(json);
  if (shape === undefined) return { skip: 'union without a single ok branch' };

  const returned = entry.returned;
  if (returned === null) return { content: { schema: shape }, name };
  if (returned.spread) return { skip: 'the handler spreads an object' };

  const properties = shape['properties'] as Record<string, unknown> | undefined;
  if (properties === undefined) return { skip: 'the schema is not an object' };

  const reshaped = returned.keys.filter((key) => properties[key] === undefined);
  if (reshaped.length > 0) {
    return { skip: `the handler returns undocumented keys: ${reshaped.join(', ')}` };
  }

  // Only what the handler actually returns can be required.
  if (Array.isArray(shape['required'])) {
    const required = (shape['required'] as string[]).filter((name) => returned.keys.includes(name));
    if (required.length > 0) shape['required'] = required;
    else delete shape['required'];
  }
  return { content: { schema: shape }, name };
}

/**
 * The request model: what the handler actually parses, taken from the zod
 * pipe it validates with. `io: 'input'` keeps the client-side shape (defaults
 * are not filled in, optional stays optional).
 */
function requestBodyFor(
  operationId: string | undefined,
  routeSchemas: RouteSchemas,
): { body?: Record<string, unknown>; skip?: string; name?: string } {
  if (operationId === undefined) return {};
  const descriptor = routeSchemas.get(operationId)?.body;
  if (descriptor === undefined) return {};

  if (descriptor.unresolved !== undefined) {
    return {
      skip: `body is parsed with ${descriptor.unresolved}, which is not a contract export`,
    };
  }
  if (descriptor.schema === undefined) return {};

  const found = (contracts as Record<string, unknown>)[descriptor.schema];
  if (found === undefined) {
    return { skip: `unknown body export ${descriptor.schema}` };
  }

  // `.omit()` / `.pick()` are how a controller drops the fields the gateway
  // supplies itself (actor, permissions), so the documented body is exactly
  // what a client must send.
  const mask = (keys: string[]): Record<string, true> =>
    Object.fromEntries(keys.map((key) => [key, true as const]));
  type ObjectSchema = {
    omit(input: unknown): unknown;
    pick(input: unknown): unknown;
    partial(): unknown;
  };
  let target: unknown = found;
  if (descriptor.omit !== undefined) {
    target = (target as ObjectSchema).omit(mask(descriptor.omit));
  }
  if (descriptor.pick !== undefined) {
    target = (target as ObjectSchema).pick(mask(descriptor.pick));
  }
  if (descriptor.partial === true) {
    target = (target as ObjectSchema).partial();
  }

  return {
    body: z.toJSONSchema(target as z.ZodType, {
      io: 'input',
      target: 'openapi-3.0',
    }) as Record<string, unknown>,
    name: componentNameFor(descriptor.schema, 'request'),
  };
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

/** A throwaway key pair: the generator never verifies a token. */
function generatedPublicKeyPem(): string {
  const { publicKey }: { publicKey: KeyObject } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  return publicKey.export({ type: 'spki', format: 'pem' }).toString();
}

describe.skipIf(!OUTPUT)('the /v1 contract is generated from the gateway', () => {
  it('writes the OpenAPI document', async () => {
    const output = OUTPUT;
    if (output === undefined) throw new Error('OPENAPI_OUT is required');

    const auth = loadGatewayAuthConfig({
      GATEWAY_JWT_PUBLIC_KEY: generatedPublicKeyPem(),
      GATEWAY_JWT_KID: 'contract-generation',
      GATEWAY_JWT_ISSUER: 'bkdash-auth',
    });
    const runtime = loadGatewayRuntimeConfig({});
    const logger = createLogger({ level: 'silent' });

    const moduleRef = await Test.createTestingModule({
      imports: [
        AppModule.forRoot({
          config,
          logger,
          auth,
          runtime,
          // No Redis and no broker: the document only needs the routes.
          throttlerStorage: new ThrottlerStorageService(),
          revocationStore: new InMemoryRevocationStore(),
        }),
      ],
    }).compile();

    const app: INestApplication = moduleRef.createNestApplication();
    // Sets the /v1 global prefix, which is what the document must show.
    configureGatewayApp(app, auth.cors);
    await app.init();

    // `configureGatewayApp` already built one document for /docs; build the
    // one we serialize through the same builder so nothing differs.
    const document = buildOpenApiDocument(app);

    // The contract is the PUBLIC /v1 surface: the probes, /metrics and the
    // bare root live outside it (they are excluded from the global prefix).
    // Stable output: sorted paths keep the diff of a route change small.
    document.paths = Object.fromEntries(
      Object.entries(document.paths)
        .filter(([path]) => path.startsWith('/v1/'))
        .sort(([a], [b]) => a.localeCompare(b)),
    );

    // Response models: the contract schema each controller validates the
    // service reply with, minus `ok` (see successShape). A route that already
    // documents its schema with @ApiResponse keeps that one.
    const routeSchemas = collectRouteSchemas(
      resolve(REPO_ROOT, 'apps/gateway/src'),
    ) as RouteSchemas;

    // Security metadata (P0.1): `x-permission` (and `x-roles` when a route
    // narrows by role) come from the gateway's OWN decorators, so the published
    // contract cannot drift from what the guards enforce. A public route loses
    // its inherited `security`, which is what tells the client "no token".
    const routeMeta = collectRouteMeta(resolve(REPO_ROOT, 'apps/gateway/src'));
    const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
    let operationsSeen = 0;
    let securityDeclared = 0;
    let failuresDeclared = 0;
    /** Every operation the document carries, by its Swagger operation id. */
    const documentedIds = new Set<string>();

    for (const item of Object.values(document.paths)) {
      for (const method of METHODS) {
        const operation = item[method];
        if (operation === undefined) continue;
        operationsSeen += 1;
        const target = operation as OperationObject & Record<string, unknown>;
        if (target.operationId !== undefined) documentedIds.add(target.operationId);
        const meta = routeMeta.get(target.operationId ?? '') ?? {
          public: false,
          permissions: [],
          roles: [],
        };
        target['x-permission'] = meta.permissions;
        if (meta.roles.length > 0) target['x-roles'] = meta.roles;
        if (meta.public) target.security = [];
        if (Array.isArray(target['x-permission'])) securityDeclared += 1;

        const responses = operation.responses;
        if (
          responses['400'] !== undefined &&
          responses['429'] !== undefined &&
          responses['500'] !== undefined &&
          responses['503'] !== undefined
        ) {
          failuresDeclared += 1;
        }
      }
    }
    console.log(
      `security metadata: ${securityDeclared}/${operationsSeen} operations declare x-permission; ` +
        `${failuresDeclared}/${operationsSeen} document the failure envelope`,
    );

    let documented = 0;
    let bodiesDocumented = 0;
    const skipped: string[] = [];
    const skippedBodies: string[] = [];
    /** operationId → the component names its body and success response take. */
    const models = new Map<string, OperationModels>();

    for (const pathItem of Object.values(document.paths)) {
      for (const operation of Object.values(pathItem)) {
        const operationId = (operation as { operationId?: string }).operationId;
        const model: OperationModels = {};
        if (operationId !== undefined) models.set(operationId, model);

        // Request models first: the same zod schema the pipe parses.
        const derivedBody = requestBodyFor(
          (operation as { operationId?: string }).operationId,
          routeSchemas,
        );
        const currentBody = (
          operation as { requestBody?: { content?: Record<string, { schema?: unknown }> } }
        ).requestBody;
        if (
          derivedBody.body !== undefined &&
          currentBody?.content?.['application/json']?.schema === undefined
        ) {
          (operation as { requestBody?: unknown }).requestBody = {
            required: true,
            content: { 'application/json': { schema: derivedBody.body } },
          };
          bodiesDocumented += 1;
          model.request = derivedBody.name;
        } else if (currentBody?.content?.['application/json']?.schema !== undefined) {
          bodiesDocumented += 1;
          model.request =
            derivedBody.name ?? operationNameFor(operationId ?? 'Operation', 'request');
        } else if (derivedBody.skip !== undefined) {
          skippedBodies.push(
            `${(operation as { operationId?: string }).operationId}: ${derivedBody.skip}`,
          );
        }

        const responses = (operation as { responses?: Record<string, unknown> }).responses;
        if (responses === undefined) continue;

        const successStatus = Object.keys(responses).find((status) => status.startsWith('2'));
        if (successStatus === undefined) continue;

        const response = responses[successStatus] as {
          description?: string;
          content?: Record<string, unknown>;
        };
        if (response.description === '' || response.description === undefined) {
          response.description = 'The answer';
        }
        const derived = responseContentFor(
          (operation as { operationId?: string }).operationId,
          routeSchemas,
        );
        const existing = response.content?.['application/json'] as { schema?: unknown } | undefined;
        const existingSchema = existing?.schema as Record<string, unknown> | undefined;

        // A hand-written `{ type: 'object', example }` describes no fields:
        // the Dart client gets an untyped model from it, so it does not count
        // as documented. The derived model replaces it, keeping the example.
        const isBareSchema =
          existingSchema !== undefined &&
          !('properties' in existingSchema) &&
          !('$ref' in existingSchema) &&
          !('allOf' in existingSchema) &&
          !('anyOf' in existingSchema) &&
          !('oneOf' in existingSchema) &&
          !('items' in existingSchema);

        if (existingSchema !== undefined && !isBareSchema) {
          // A modelled hand-written @ApiResponse wins; it is not a gap.
          documented += 1;
          model.response = derived.name ?? operationNameFor(operation.operationId, 'response');
        } else if (derived.content !== undefined) {
          const example = existingSchema?.['example'];
          response.content = {
            ...response.content,
            'application/json': {
              schema:
                example === undefined
                  ? derived.content.schema
                  : { ...derived.content.schema, example },
            },
          };
          documented += 1;
          model.response = derived.name ?? operationNameFor(operation.operationId, 'response');
        } else if (isBareSchema) {
          skipped.push(`${operation.operationId}: the hand-written schema is a bare object`);
        } else {
          skipped.push(`${operation.operationId}: ${derived.skip}`);
        }
      }
    }
    console.log(`response models: ${documented} documented, ${skipped.length} skipped`);
    for (const line of skipped) console.log(`  skipped ${line}`);
    console.log(`request models: ${bodiesDocumented} documented, ${skippedBodies.length} skipped`);
    for (const line of skippedBodies) console.log(`  skipped body ${line}`);

    // P0.1: every DTO is one NAMED component, referenced with $ref. Inline
    // bodies make the generated Dart client emit one anonymous class per
    // endpoint, which is what blocks P2.1.
    const contract = document as unknown as DocumentLike;
    const registry = hoistInlineModels(contract, models);
    console.log(`named models: ${registry.names.length} written to components.schemas`);

    // P0.1: the document is the PUBLIC /v1 surface. The Swagger builder emits
    // components for routes that were filtered out (the /health probes), so
    // drop anything the published paths cannot reach. A clean contract has no
    // unused component, which is what keeps Redocly at zero warnings apart
    // from the server origin.
    const pruned = pruneUnusedSchemas(contract);
    if (pruned.length > 0) console.log(`unused components pruned: ${pruned.join(', ')}`);

    // The gate: a route without a request or response model is a route the
    // generated Dart client cannot call. Document it instead of shipping it.
    expect(skipped, 'every operation needs a response model').toEqual([]);
    expect(skippedBodies, 'every body needs a request model').toEqual([]);
    expect(securityDeclared, 'every operation declares x-permission').toBe(operationsSeen);
    expect(failuresDeclared, 'every operation documents 400/429/500/503').toBe(operationsSeen);
    expect(document.servers?.length, 'the document names its deployment').toBeGreaterThan(0);

    // P0.1: every mutation documents `Idempotency-Key`, except the reasoned
    // exemptions of idempotency-policy.ts. A new mutation gets the header by
    // convention, so this inventory only fails when a route is added to the
    // exemption table without also being a real, bare mutation.
    const mutations: Array<{
      id: string;
      parameters: unknown[];
      pathParameters: unknown[];
    }> = [];
    for (const [path, item] of Object.entries(document.paths)) {
      for (const method of ['post', 'put', 'patch', 'delete'] as const) {
        const operation = item[method];
        if (operation === undefined) continue;
        mutations.push({
          id: operation.operationId ?? `${method} ${path}`,
          parameters: operation.parameters ?? [],
          pathParameters: (item.parameters ?? []) as unknown[],
        });
      }
    }
    const hasHeader = (mutation: {
      parameters: unknown[];
      pathParameters: unknown[];
    }): boolean =>
      documentsIdempotencyHeader(mutation.parameters) ||
      documentsIdempotencyHeader(mutation.pathParameters);
    const headerCount = (parameters: unknown[]): number =>
      (
        parameters as Array<{
          $ref?: unknown;
          in?: unknown;
          name?: unknown;
        }>
      ).filter(
        (parameter) =>
          parameter.$ref === undefined &&
          parameter.in === 'header' &&
          typeof parameter.name === 'string' &&
          parameter.name.toLowerCase() === 'idempotency-key',
      ).length;

    const guardedWithoutHeader = mutations
      .filter(
        (mutation) =>
          !hasHeader(mutation) && idempotencyExemption(mutation.id) === undefined,
      )
      .map((mutation) => mutation.id)
      .sort();
    const exemptionIds = mutations
      .filter((mutation) => idempotencyExemption(mutation.id) !== undefined)
      .map((mutation) => mutation.id)
      .sort();
    const bareExemptions = mutations
      .filter((mutation) => !hasHeader(mutation))
      .map((mutation) => mutation.id)
      .filter((id) => idempotencyExemption(id) !== undefined)
      .sort();
    const duplicateHeaders = mutations
      .filter((mutation) => headerCount(mutation.parameters) > 1)
      .map((mutation) => mutation.id);

    expect(
      guardedWithoutHeader,
      'every guarded mutation documents Idempotency-Key',
    ).toEqual([]);
    expect(
      bareExemptions,
      'every reasoned exemption is a mutation that deliberately omits the header',
    ).toEqual(exemptionIds);
    expect(
      duplicateHeaders,
      'no mutation documents Idempotency-Key twice',
    ).toEqual([]);
    expect(
      exemptionIds,
      'every entry in IDEMPOTENCY_EXEMPTIONS is a real mutation of this contract',
    ).toEqual(Object.keys(IDEMPOTENCY_EXEMPTIONS).sort());
    expect(exemptionIds).toHaveLength(6);
    console.log(
      `idempotency headers: ${String(mutations.length - bareExemptions.length)}/${String(mutations.length)} mutations documented; ${String(bareExemptions.length)} reasoned exemptions`,
    );
    expect(
      document.components?.schemas?.['ErrorEnvelope'],
      'the shared error envelope is one component schema',
    ).toBeDefined();
    expect(registry.names.length, 'the contract names its models').toBeGreaterThan(0);
    expect(
      inlineModelOperations(contract),
      'every request body and success response is a named $ref',
    ).toEqual([]);
    expect(unresolvedRefs(contract), 'every $ref resolves to a component').toEqual([]);
    // P2.1: a parameter published with `schema: {}` cannot be typed by a
    // client generator, which then skips the operation entirely (six routes
    // were dropped before this gate).
    expect(
      untypedParameters(contract),
      'every parameter names its schema type',
    ).toEqual([]);

    // The count gate: the document is exactly the gateway's routes. The one
    // route outside the /v1 client surface is the `GET /v1` identity canary.
    const undocumented = [...routeMeta.keys()].filter((id) => !documentedIds.has(id));
    expect(undocumented, 'every gateway route is documented').toEqual([
      'AppController_identity',
    ]);
    expect(
      [...documentedIds].filter((id) => !routeMeta.has(id)),
      'every documented operation exists on a gateway route',
    ).toEqual([]);

    await writeFile(
      resolve(process.cwd(), output),
      `${JSON.stringify(document, null, 2)}\n`,
      'utf8',
    );
    await app.close();
  }, 120_000);
});
