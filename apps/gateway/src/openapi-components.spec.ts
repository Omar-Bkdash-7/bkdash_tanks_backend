import { describe, expect, it } from 'vitest';
import {
  ComponentRegistry,
  componentNameFor,
  hoistInlineModels,
  inlineModelOperations,
  operationNameFor,
  pruneUnusedSchemas,
  unresolvedRefs,
  untypedParameters,
  type DocumentLike,
  type OperationModels,
} from './openapi-components.js';

/** A document with the given operations, shaped like the generator's output. */
function documentOf(
  operations: Record<string, { request?: unknown; response?: unknown }>,
): DocumentLike {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const [operationId, model] of Object.entries(operations)) {
    const operation: Record<string, unknown> = { operationId, responses: {} };
    if (model.request !== undefined) {
      operation['requestBody'] = {
        content: { 'application/json': { schema: model.request } },
      };
    }
    if (model.response !== undefined) {
      operation['responses'] = {
        '200': { description: '', content: { 'application/json': { schema: model.response } } },
      };
    }
    paths[`/v1/${operationId}`] = { post: operation };
  }
  return { paths, components: { schemas: {} } };
}

describe('componentNameFor', () => {
  it('names a request from the contract message it parses', () => {
    expect(componentNameFor('orderCreateMessageSchema', 'request')).toBe('OrderCreateRequest');
    expect(componentNameFor('fuelCreateMessageSchema', 'request')).toBe('FuelCreateRequest');
    expect(componentNameFor('customerUpdateMessageSchema', 'request')).toBe(
      'CustomerUpdateRequest',
    );
  });

  it('keeps a response name that already says it is the answer', () => {
    expect(componentNameFor('orderCreateResponseSchema', 'response')).toBe('OrderCreateResponse');
    expect(componentNameFor('customerMeResponseSchema', 'response')).toBe('CustomerMeResponse');
    expect(componentNameFor('financeProfitLossReportSchema', 'response')).toBe(
      'FinanceProfitLossReport',
    );
  });

  it('never produces a positional name', () => {
    const names = [
      'orderCreateMessageSchema',
      'orderCreateResponseSchema',
      'stockBalanceRowSchema',
      'bomLineInputSchema',
    ].map((name) => componentNameFor(name, 'request'));
    for (const name of names) expect(name).not.toMatch(/^Schema\d*$/);
  });
});

describe('operationNameFor', () => {
  it('falls back to the route when a schema has no contract export', () => {
    expect(operationNameFor('OrdersController_create', 'response')).toBe('OrdersCreateResponse');
    expect(operationNameFor('StockController_balances', 'request')).toBe(
      'StockBalancesRequest',
    );
  });
});

describe('ComponentRegistry', () => {
  const order = { type: 'object', properties: { id: { type: 'string' } } };

  it('reuses one component for the same shape under the same name', () => {
    const registry = new ComponentRegistry();
    expect(registry.add(order, 'OrderResponse', 'A')).toBe('OrderResponse');
    expect(registry.add({ ...order }, 'OrderResponse', 'A')).toBe('OrderResponse');
    expect(registry.names).toEqual(['OrderResponse']);
  });

  it('moves a different shape to the operation-derived fallback', () => {
    const registry = new ComponentRegistry();
    registry.add(order, 'OrderResponse', 'A');
    const other = { type: 'object', properties: { id: { type: 'number' } } };
    expect(registry.add(other, 'OrderResponse', 'OrdersCreateResponse')).toBe(
      'OrdersCreateResponse',
    );
    expect(Object.keys(registry.schemas)).toEqual(['OrderResponse', 'OrdersCreateResponse']);
  });

  it('keeps a numeric suffix when the fallback is taken too', () => {
    const registry = new ComponentRegistry();
    // Occupy both the preferred name and the fallback with other shapes.
    registry.add(order, 'OrderResponse', 'A');
    const second = { type: 'object', properties: { id: { type: 'number' } } };
    registry.add(second, 'OrdersCreateResponse', 'B');

    const third = { type: 'object', properties: { id: { type: 'boolean' } } };
    const fourth = { type: 'object', properties: { id: { type: 'null' } } };
    expect(registry.add(third, 'OrderResponse', 'OrdersCreateResponse')).toBe(
      'OrdersCreateResponseV2',
    );
    expect(registry.add(fourth, 'OrderResponse', 'OrdersCreateResponse')).toBe(
      'OrdersCreateResponseV3',
    );
  });
});

describe('hoistInlineModels', () => {
  it('replaces an inline body and response with a $ref to a named component', () => {
    const document = documentOf({
      orderCreate: {
        request: { type: 'object', properties: { note: { type: 'string' } } },
        response: { type: 'object', properties: { order: { type: 'object' } } },
      },
    });
    const models = new Map<string, OperationModels>([
      ['orderCreate', { request: 'OrderCreateRequest', response: 'OrderCreateResponse' }],
    ]);

    const registry = hoistInlineModels(document, models);

    const operation = document.paths['/v1/orderCreate']?.['post'] as Record<string, unknown>;
    const body = operation['requestBody'] as {
      content: Record<string, { schema: unknown }>;
    };
    const responses = operation['responses'] as {
      '200': { content: Record<string, { schema: unknown }> };
    };
    expect(body.content['application/json']?.schema).toEqual({
      $ref: '#/components/schemas/OrderCreateRequest',
    });
    expect(responses['200'].content['application/json']?.schema).toEqual({
      $ref: '#/components/schemas/OrderCreateResponse',
    });
    expect(registry.names).toEqual(['OrderCreateRequest', 'OrderCreateResponse']);
    expect(unresolvedRefs(document)).toEqual([]);
    expect(inlineModelOperations(document)).toEqual([]);
  });

  it('keeps the example on the media type, not inside the component', () => {
    const document = documentOf({
      balances: {
        response: {
          type: 'object',
          properties: { total: { type: 'number' } },
          example: { total: 1 },
        },
      },
    });
    hoistInlineModels(
      document,
      new Map([['balances', { response: 'BalancesListResponse' }]]),
    );

    const operation = document.paths['/v1/balances']?.['post'] as Record<string, unknown>;
    const media = (operation['responses'] as { '200': { content: Record<string, unknown> } })[
      '200'
    ].content['application/json'] as { example?: unknown };
    expect(media.example).toEqual({ total: 1 });
    expect(document.components?.schemas?.['BalancesListResponse']).toEqual({
      type: 'object',
      properties: { total: { type: 'number' } },
    });
  });

  it('is idempotent: a second pass hoists nothing', () => {
    const document = documentOf({
      orderCreate: { response: { type: 'object', properties: { order: { type: 'object' } } } },
    });
    const models = new Map([['orderCreate', { response: 'OrderCreateResponse' }]]);
    const first = hoistInlineModels(document, models);
    const second = hoistInlineModels(document, models);
    expect(first.names).toEqual(['OrderCreateResponse']);
    expect(second.names).toEqual([]);
  });

  it('names a hand-written model from its operation', () => {
    const document = documentOf({
      StockController_balances: { response: { type: 'object', properties: { total: {} } } },
    });
    const registry = hoistInlineModels(document, new Map());
    expect(registry.names).toEqual(['StockBalancesResponse']);
  });
});

describe('pruneUnusedSchemas', () => {
  it('drops a component the published paths cannot reach', () => {
    const document: DocumentLike = {
      paths: {
        '/v1/orders': {
          get: {
            operationId: 'list',
            responses: {
              '200': {
                content: {
                  'application/json': {
                    schema: { $ref: '#/components/schemas/OrdersResponse' },
                  },
                },
              },
            },
          },
        },
      },
      components: {
        schemas: {
          OrdersResponse: {
            type: 'object',
            properties: { line: { $ref: '#/components/schemas/OrderLine' } },
          },
          OrderLine: { type: 'object' },
          HealthController_ready_response: { type: 'object' },
        },
      },
    };

    expect(pruneUnusedSchemas(document)).toEqual(['HealthController_ready_response']);
    expect(Object.keys(document.components?.schemas ?? {}).sort()).toEqual([
      'OrderLine',
      'OrdersResponse',
    ]);
  });

  it('prunes a chain that no root references, and keeps one that is reachable', () => {
    const chain = {
      Wrapper: { $ref: '#/components/schemas/Leaf' },
      Leaf: { type: 'string' },
    };
    expect(
      pruneUnusedSchemas({ paths: {}, components: { schemas: { ...chain } } }),
    ).toEqual(['Leaf', 'Wrapper']);

    const reachable = {
      paths: {
        '/v1/wrapped': {
          get: {
            responses: {
              '200': {
                content: {
                  'application/json': {
                    schema: { $ref: '#/components/schemas/Wrapper' },
                  },
                },
              },
            },
          },
        },
      },
      components: { schemas: { ...chain } },
    } as DocumentLike;
    expect(pruneUnusedSchemas(reachable)).toEqual([]);
  });
});

describe('gates', () => {
  it('reports an inline body and an inline response', () => {
    const document = documentOf({
      inline: { request: { type: 'object' }, response: { type: 'object' } },
    });
    expect(inlineModelOperations(document)).toEqual([
      'POST /v1/inline (request body)',
      'POST /v1/inline (success response)',
    ]);
  });

  it('reports a $ref that resolves to no component', () => {
    const document = documentOf({
      dangling: { response: { $ref: '#/components/schemas/Missing' } },
    });
    expect(unresolvedRefs(document)).toEqual(['#/components/schemas/Missing']);
  });

  it('accepts a $ref that resolves', () => {
    const document: DocumentLike = {
      paths: {
        '/v1/orders': {
          get: {
            operationId: 'list',
            responses: {
              '200': { content: { 'application/json': { schema: { $ref: '#/components/schemas/OrdersListResponse' } } } },
            },
          },
        },
      },
      components: { schemas: { OrdersListResponse: { type: 'object' } } },
    };
    expect(unresolvedRefs(document)).toEqual([]);
    expect(inlineModelOperations(document)).toEqual([]);
  });
});

describe('untypedParameters', () => {
  it('names a parameter whose schema is empty', () => {
    const document = {
      paths: {
        '/v1/reports/receivables-aging': {
          get: {
            operationId: 'ReportsController_aging',
            parameters: [
              { name: 'customerId', in: 'query', required: false, schema: {} },
            ],
          },
        },
      },
    } as unknown as DocumentLike;
    expect(untypedParameters(document)).toEqual([
      'GET /v1/reports/receivables-aging customerId (schema has no type)',
    ]);
  });

  it('accepts a typed leaf and a $ref', () => {
    const document = {
      paths: {
        '/v1/exchange-rates/history': {
          get: {
            operationId: 'ExchangeRatesController_history',
            parameters: [
              { name: 'asOf', in: 'query', schema: { type: 'string', format: 'date' } },
              { name: 'limit', in: 'query', schema: { type: 'integer' } },
              { $ref: '#/components/parameters/IfNoneMatch' },
            ],
          },
        },
      },
    } as unknown as DocumentLike;
    expect(untypedParameters(document)).toEqual([]);
  });
});
