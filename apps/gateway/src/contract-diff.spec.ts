import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const run = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const SCRIPT = join(REPO_ROOT, 'scripts/contract-diff.mjs');

/**
 * The compatibility gate (P0.1) has to BITE, not just be present: a breaking
 * change to the published contract must fail the build. This exercises the
 * real script through its CLI, because the workflow runs it as a process.
 */

/** One operation answering `{ id, total }`, with `total` required. */
function documentWith(fields: Record<string, unknown>, required: string[]) {
  return {
    openapi: '3.0.0',
    info: { title: 'contract-diff test', version: '1.0.0' },
    paths: {
      '/v1/orders': {
        get: {
          operationId: 'OrdersController_list',
          responses: {
            '200': {
              description: 'The page',
              content: {
                'application/json': {
                  schema: { type: 'object', required, properties: fields },
                },
              },
            },
          },
        },
      },
    },
  };
}

let dir = '';

/** Runs the gate with `head` against `base` and returns its exit code. */
async function diff(base: unknown, head: unknown): Promise<number> {
  const basePath = join(dir, 'base.json');
  const headPath = join(dir, 'head.json');
  await writeFile(basePath, JSON.stringify(base), 'utf8');
  await writeFile(headPath, JSON.stringify(head), 'utf8');

  try {
    await run(process.execPath, [SCRIPT, '--base', basePath, '--head', headPath], {
      cwd: REPO_ROOT,
    });
    return 0;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'number' ? code : 3;
  }
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'contract-diff-'));
});

afterAll(async () => {
  if (dir !== '') await rm(dir, { recursive: true, force: true });
});

describe('scripts/contract-diff.mjs', () => {
  const base = documentWith({ id: { type: 'string' }, total: { type: 'string' } }, [
    'id',
    'total',
  ]);

  it('passes an unchanged contract', async () => {
    expect(await diff(base, base)).toBe(0);
  });

  it('passes a new OPTIONAL field', async () => {
    const head = documentWith(
      { id: { type: 'string' }, total: { type: 'string' }, note: { type: 'string' } },
      ['id', 'total'],
    );
    expect(await diff(base, head)).toBe(0);
  });

  it('fails when a required response field is removed', async () => {
    const head = documentWith({ id: { type: 'string' } }, ['id']);
    expect(await diff(base, head)).toBe(2);
  });

  it('passes when an untyped response object gains its typed required fields', async () => {
    const withItemSchema = (itemSchema: Record<string, unknown>) => ({
      openapi: '3.0.0',
      info: { title: 'contract-diff test', version: '1.0.0' },
      paths: {
        '/v1/items': {
          get: {
            operationId: 'ItemsController_list',
            responses: {
              '200': {
                description: 'The page',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      required: ['items'],
                      properties: {
                        items: { type: 'array', items: itemSchema },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
    const opaque = withItemSchema({ type: 'object' });
    const typed = withItemSchema({
      type: 'object',
      required: ['itemId'],
      properties: { itemId: { type: 'string' } },
    });
    expect(await diff(opaque, typed)).toBe(0);
  });

  it('fails when an untyped request body gains a required field', async () => {
    const withBody = (schema: Record<string, unknown>) => ({
      openapi: '3.0.0',
      info: { title: 'contract-diff test', version: '1.0.0' },
      paths: {
        '/v1/orders': {
          post: {
            operationId: 'OrdersController_create',
            requestBody: {
              content: { 'application/json': { schema } },
            },
            responses: { '201': { description: 'created' } },
          },
        },
      },
    });
    const opaque = withBody({ type: 'object' });
    const typed = withBody({
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string' } },
    });
    expect(await diff(opaque, typed)).toBe(2);
  });

  it('fails when a required field becomes optional in the request body', async () => {
    const withBody = (required: string[] | undefined) => ({
      openapi: '3.0.0',
      info: { title: 'contract-diff test', version: '1.0.0' },
      paths: {
        '/v1/orders': {
          post: {
            operationId: 'OrdersController_create',
            requestBody: {
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    ...(required === undefined ? {} : { required }),
                    properties: { id: { type: 'string' } },
                  },
                },
              },
            },
            responses: { '201': { description: 'created' } },
          },
        },
      },
    });
    expect(await diff(withBody(['id']), withBody(undefined))).toBe(0);
    expect(await diff(withBody(undefined), withBody(['id']))).toBe(2);
  });

  it('fails when a path is removed', async () => {
    expect(await diff(base, { ...base, paths: {} })).toBe(2);
  });
});
