/**
 * Named component schemas for the /v1 contract (P0.1).
 *
 * The generator converts the contract's zod schemas into OpenAPI at the
 * operation that uses them. Left inline, the same DTO is published once per
 * endpoint: a generated Dart client then gets one anonymous class per
 * (`GET /v1/orders`, `POST /v1/orders`, …) instead of one `OrderCreateRequest`
 * it can share. P2.1 is blocked on exactly that, so every request body and
 * success response is hoisted into `components.schemas` and referenced with
 * `$ref`.
 *
 * Names are derived from the CONTRACT export, not from an arbitrary counter:
 * `orderCreateMessageSchema` is what the service actually validates, so
 * `OrderCreateRequest` is a name the backend and the app both recognise. A
 * hand-written `@ApiResponse` has no export, and falls back to the operation
 * (`OrdersController_create` → `OrdersCreateResponse`). Names are never
 * `Schema1`, and a component is never silently renamed between generations.
 */

/** A schema node of the generated document (the subset this module touches). */
export type SchemaNode = Record<string, unknown>;

/** The document shape this module reads and rewrites. */
export interface DocumentLike {
  paths: Record<string, Record<string, unknown>>;
  components?: { schemas?: Record<string, SchemaNode> };
}

export type ModelDirection = 'request' | 'response';

/** Which named model one operation uses, if any. */
export interface OperationModels {
  request?: string;
  response?: string;
}

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

/** `orderCreateMessage` → `OrderCreateMessage`; the identifier is already semantic. */
function pascalCase(identifier: string): string {
  return identifier
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word !== '')
    .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .join('');
}

function stripSuffix(text: string, suffix: string): string | undefined {
  return text.endsWith(suffix) ? text.slice(0, -suffix.length) : undefined;
}

/**
 * The component name for one contract export.
 *
 * A request drops the RPC word the client never sends (`Message`, `Body`) and
 * ends in `Request`; a response keeps a word that already says "this is the
 * answer" (`Response`, `Report`, `Snapshot`, …) and otherwise gets `Response`.
 */
export function componentNameFor(sourceName: string, direction: ModelDirection): string {
  const identifier = stripSuffix(sourceName, 'Schema') ?? sourceName;
  const base = pascalCase(identifier);
  if (direction === 'request') {
    for (const suffix of ['Message', 'Body'] as const) {
      const stripped = stripSuffix(base, suffix);
      if (stripped !== undefined) return `${stripped}Request`;
    }
    return base.endsWith('Request') ? base : `${base}Request`;
  }
  return /(Response|Report|Snapshot|Page|Payload)$/.test(base) ? base : `${base}Response`;
}

/**
 * The name of a model that has no contract export (a hand-written
 * `@ApiResponse`), derived from the Swagger operation id:
 * `OrdersController_create` → `OrdersCreateResponse`.
 */
export function operationNameFor(operationId: string, direction: ModelDirection): string {
  const base = pascalCase(operationId.replace(/Controller/g, '_'));
  return direction === 'request' ? `${base}Request` : `${base}Response`;
}

/**
 * Two schemas are the same model when their sorted, example-free JSON matches:
 * `example` is documentation of one use, not part of the shape, so the same
 * DTO borrowed by two endpoints is one component with two examples.
 */
function identityOf(node: unknown): string {
  if (Array.isArray(node)) return `[${node.map(identityOf).join(',')}]`;
  if (node !== null && typeof node === 'object') {
    const entries = Object.entries(node as Record<string, unknown>)
      .filter(([key]) => key !== 'example')
      .sort(([a], [b]) => a.localeCompare(b));
    const body = entries.map(([key, value]) => `${JSON.stringify(key)}:${identityOf(value)}`);
    return `{${body.join(',')}}`;
  }
  return JSON.stringify(node) ?? 'null';
}

/**
 * The set of named schemas of one generated document.
 *
 * The preferred name wins whenever it is free or already holds the same shape.
 * A different shape under the same preferred name (two routes masking one
 * contract schema differently) moves to the operation-derived fallback, and a
 * numeric suffix keeps the registry total. Insertion order is the iteration
 * order of the document, which the generator sorts, so the names are stable
 * across runs.
 */
export class ComponentRegistry {
  private readonly identities = new Map<string, string>();

  readonly schemas: Record<string, SchemaNode> = {};

  /** The names added, in registration order (for the generation report). */
  readonly names: string[] = [];

  /** The component name for `schema`, registering it the first time. */
  add(schema: SchemaNode, preferred: string, fallback: string): string {
    const identity = identityOf(schema);
    const existing = this.identities.get(identity);
    if (existing !== undefined) return existing;

    let name = preferred;
    if (this.schemas[name] !== undefined) name = fallback;
    for (let suffix = 2; this.schemas[name] !== undefined; suffix += 1) {
      name = `${fallback}V${suffix}`;
    }

    this.schemas[name] = schema;
    this.identities.set(identity, name);
    this.names.push(name);
    return name;
  }
}

/** A `$ref` to one of this document's own components. */
function isReference(schema: unknown): boolean {
  return (
    schema !== null &&
    typeof schema === 'object' &&
    typeof (schema as SchemaNode)['$ref'] === 'string'
  );
}

interface MediaType {
  schema?: unknown;
  example?: unknown;
}

/** `requestBody.content['application/json']`, when the operation has a body. */
function requestMedia(operation: Record<string, unknown>): MediaType | undefined {
  const body = operation['requestBody'] as { content?: Record<string, MediaType> } | undefined;
  return body?.content?.['application/json'];
}

/** The 2xx response media of one operation (the first documented success). */
function successMedia(operation: Record<string, unknown>): MediaType | undefined {
  const responses = operation['responses'] as Record<string, unknown> | undefined;
  if (responses === undefined) return undefined;
  const status = Object.keys(responses).find((key) => key.startsWith('2'));
  if (status === undefined) return undefined;
  const response = responses[status] as { content?: Record<string, MediaType> } | undefined;
  return response?.content?.['application/json'];
}

/**
 * Moves `example` out of the schema and onto the media type, so a component is
 * a shape and every use keeps its own example.
 */
function hoist(
  media: MediaType,
  registry: ComponentRegistry,
  preferred: string,
  fallback: string,
): string {
  const schema = media.schema as SchemaNode;
  const { example, ...shape } = schema;
  if (example !== undefined && media.example === undefined) media.example = example;

  const name = registry.add(shape, preferred, fallback);
  media.schema = { $ref: `#/components/schemas/${name}` };
  return name;
}

/**
 * Replaces every inline request body and success response with a `$ref` to a
 * named component. Idempotent: a second call finds only `$ref`s and does
 * nothing.
 */
export function hoistInlineModels(
  document: DocumentLike,
  models: Map<string, OperationModels>,
): ComponentRegistry {
  const registry = new ComponentRegistry();

  for (const item of Object.values(document.paths)) {
    for (const method of HTTP_METHODS) {
      const operation = item[method] as Record<string, unknown> | undefined;
      if (operation === undefined) continue;
      const operationId = operation['operationId'] as string | undefined;
      const names = operationId === undefined ? undefined : models.get(operationId);

      const body = requestMedia(operation);
      if (body?.schema !== undefined && !isReference(body.schema)) {
        hoist(
          body,
          registry,
          names?.request ?? operationNameFor(operationId ?? 'Operation', 'request'),
          operationNameFor(operationId ?? 'Operation', 'request'),
        );
      }

      const success = successMedia(operation);
      if (success?.schema !== undefined && !isReference(success.schema)) {
        hoist(
          success,
          registry,
          names?.response ?? operationNameFor(operationId ?? 'Operation', 'response'),
          operationNameFor(operationId ?? 'Operation', 'response'),
        );
      }
    }
  }

  if (registry.names.length > 0) {
    document.components ??= {};
    document.components.schemas ??= {};
    Object.assign(document.components.schemas, registry.schemas);
  }
  return registry;
}

/** Every `$ref` string in the document, in document order. */
export function collectRefs(node: unknown, into: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const child of node) collectRefs(child, into);
    return into;
  }
  if (node !== null && typeof node === 'object') {
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (key === '$ref' && typeof value === 'string') into.push(value);
      else collectRefs(value, into);
    }
  }
  return into;
}

/**
 * The `$ref`s that do not resolve to a component of this document. A client
 * generator given one silently emits an untyped field, so generation fails.
 */
export function unresolvedRefs(document: DocumentLike): string[] {
  const schemas = document.components?.schemas ?? {};
  const prefix = '#/components/schemas/';
  const missing = new Set<string>();
  for (const ref of collectRefs(document)) {
    if (!ref.startsWith(prefix)) {
      missing.add(ref);
      continue;
    }
    const name = ref.slice(prefix.length);
    if (schemas[name] === undefined) missing.add(ref);
  }
  return [...missing].sort();
}

const SCHEMA_REF_PREFIX = '#/components/schemas/';

/**
 * Drops every component schema the document no longer references.
 *
 * The Swagger builder emits components for every controller, including routes
 * that are later filtered out of the public `/v1` contract (the `/health`
 * probes). Left behind, those components are Redocly `no-unused-components`
 * warnings and a generated client emits classes it can never call, so the
 * generator prunes everything unreachable from the published paths. The walk is
 * transitive: a referenced schema that references another keeps it too.
 *
 * Returns the removed names, sorted, so the generator can report them.
 */
export function pruneUnusedSchemas(document: DocumentLike): string[] {
  const schemas = document.components?.schemas;
  if (schemas === undefined) return [];

  const roots: string[] = [];
  for (const [key, value] of Object.entries(document as unknown as Record<string, unknown>)) {
    if (key === 'components') continue;
    collectRefs(value, roots);
  }
  const components = document.components as Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(components ?? {})) {
    if (key === 'schemas') continue;
    collectRefs(value, roots);
  }

  const reachable = new Set<string>();
  const queue = roots
    .filter((ref) => ref.startsWith(SCHEMA_REF_PREFIX))
    .map((ref) => ref.slice(SCHEMA_REF_PREFIX.length));
  while (queue.length > 0) {
    const name = queue.pop() as string;
    if (reachable.has(name) || schemas[name] === undefined) continue;
    reachable.add(name);
    for (const ref of collectRefs(schemas[name])) {
      if (ref.startsWith(SCHEMA_REF_PREFIX)) {
        queue.push(ref.slice(SCHEMA_REF_PREFIX.length));
      }
    }
  }

  const removed = Object.keys(schemas).filter((name) => !reachable.has(name));
  for (const name of removed) delete schemas[name];
  return removed.sort();
}

/**
 * The parameters whose schema does not name a type.
 *
 * An `@ApiQuery` without `schema` publishes `schema: {}`, and no client
 * generator can type a parameter from an empty schema: swagger_parser skipped
 * six of this contract's operations outright, which is exactly the instability
 * P2.1's gate forbids. A query string always carries strings, so the route's
 * own decorator must say so.
 */
export function untypedParameters(document: DocumentLike): string[] {
  const untyped: string[] = [];
  for (const [path, item] of Object.entries(document.paths)) {
    for (const method of HTTP_METHODS) {
      const operation = item[method] as { parameters?: unknown[] } | undefined;
      if (operation === undefined) continue;
      for (const parameter of operation.parameters ?? []) {
        const node = parameter as {
          $ref?: string;
          name?: string;
          in?: string;
          schema?: Record<string, unknown>;
        };
        // A `$ref`ed parameter is checked where its component is declared.
        if (node.$ref !== undefined) continue;
        const label = `${method.toUpperCase()} ${path} ${node.name ?? '?'}`;
        const schema = node.schema;
        if (schema === undefined) {
          untyped.push(`${label} (no schema)`);
          continue;
        }
        const typed =
          'type' in schema ||
          '$ref' in schema ||
          'allOf' in schema ||
          'anyOf' in schema ||
          'oneOf' in schema;
        if (!typed) untyped.push(`${label} (schema has no type)`);
      }
    }
  }
  return untyped;
}

/**
 * The operations whose request body or success response is still inline.
 * This is the gate that makes the naming rule bite: a new route that
 * documents no model fails generation instead of shipping an anonymous DTO.
 */
export function inlineModelOperations(document: DocumentLike): string[] {
  const inline: string[] = [];
  for (const [path, item] of Object.entries(document.paths)) {
    for (const method of HTTP_METHODS) {
      const operation = item[method] as Record<string, unknown> | undefined;
      if (operation === undefined) continue;
      const label = `${method.toUpperCase()} ${path}`;

      const body = requestMedia(operation);
      if (body !== undefined && body.schema !== undefined && !isReference(body.schema)) {
        inline.push(`${label} (request body)`);
      }

      const success = successMedia(operation);
      if (success !== undefined && success.schema !== undefined && !isReference(success.schema)) {
        inline.push(`${label} (success response)`);
      }
      if (success !== undefined && success.schema === undefined) {
        inline.push(`${label} (success response has no schema)`);
      }
    }
  }
  return inline;
}
