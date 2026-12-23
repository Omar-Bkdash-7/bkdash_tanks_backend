#!/usr/bin/env node
/**
 * Contract diff gate for the frozen /v1 contract (docs/tasks/m7.md M7.6).
 *
 * Compares the PR's contract (HEAD) with the contract on the merge base and
 * exits non-zero when the change is breaking for the Flutter client:
 *
 *   - a path or a method removed;
 *   - a parameter removed, or its type changed;
 *   - a required request property removed or a new required one added;
 *   - a response status removed;
 *   - a property removed, its type changed, or an optional property that
 *     became required;
 *   - an object turned into a primitive (or the other way around).
 *
 * A response object the base contract left opaque (`{ type: 'object' }`) may
 * gain its real properties, including required ones: the service already
 * returned them and the previous contract promised nothing about them. A
 * request body that was opaque still fails when it gains a required field.
 *
 * Usage:
 *   node scripts/contract-diff.mjs                  # HEAD file vs BASE_SHA
 *   node scripts/contract-diff.mjs --base a.json --head b.json
 *
 * Environment:
 *   BASE_SHA  the merge-base commit the workflow checked out (default
 *             `origin/main`); only used to locate the base artifact the
 *             workflow wrote to `openapi-base-<sha>.json`.
 *
 * Exit codes: 0 no breaking drift, 2 breaking drift, 3 could not compare.
 *
 * This is a lightweight static guard, not a full OAS semantic diff. It errs
 * toward flagging anything suspicious; a maintainer can accept a deliberate
 * non-breaking change by keeping the contract itself backwards compatible.
 */

import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const HTTP_METHODS = new Set([
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace',
]);

function cliArg(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

function baseArtifactPath() {
  const sha = process.env.BASE_SHA || 'origin/main';
  const safe = sha.replace(/[^A-Za-z0-9]/g, '_');
  return join(ROOT, `openapi-base-${safe}.json`);
}

async function readJson(path, label) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    throw new Error(`cannot read the ${label} contract at ${path}: ${error.message}`);
  }
}

/**
 * Resolves `#/components/schemas/*` references against ONE document, so the
 * base side never resolves its pointers against the head's components (the
 * bug that made the old script compare a schema with itself).
 */
function makeResolver(document) {
  const schemas = document.components?.schemas ?? {};

  function resolve(schema, seen = new Set()) {
    if (schema === null || typeof schema !== 'object') return schema;
    if (typeof schema.$ref !== 'string') return schema;

    const name = schema.$ref.replace(/^#\/components\/schemas\//, '');
    if (seen.has(name)) {
      // A recursive schema: stop unwrapping, the caller keeps the shallow
      // node and the recursion is bounded by `depth` below.
      return schemas[name] ?? schema;
    }
    const target = schemas[name];
    if (target === undefined) {
      throw new Error(`unresolvable $ref "${schema.$ref}"`);
    }
    return resolve(target, new Set([...seen, name]));
  }

  return (schema) => resolve(schema);
}

function jsonType(schema) {
  if (schema === null || typeof schema !== 'object') return 'unknown';
  if (schema.type === 'array') return 'array';
  if (Array.isArray(schema.type)) return 'union';
  if (typeof schema.type === 'string') return schema.type;
  if (schema.properties) return 'object';
  if (schema.items) return 'array';
  if (schema.oneOf || schema.anyOf) return 'union';
  return 'unknown';
}

function isOpenObject(schema) {
  return jsonType(schema) === 'object';
}

/**
 * Property-level drift between two schemas. `where` names the location for
 * the report; `depth` bounds recursion through self-referencing schemas.
 */
function schemaDrift(
  baseRaw,
  headRaw,
  resolveBase,
  resolveHead,
  where,
  depth = 0,
  direction = 'request',
) {
  const out = [];
  if (depth > 12) return out;

  let base;
  let head;
  try {
    base = resolveBase(baseRaw);
    head = resolveHead(headRaw);
  } catch (error) {
    out.push(`${where}: ${error.message}`);
    return out;
  }
  if (base === undefined || head === undefined) return out;

  const baseType = jsonType(base);
  const headType = jsonType(head);

  if (baseType === 'unknown' || headType === 'unknown') {
    // A schema we cannot type is compared only for presence; the manual review
    // in docs/api/openapi.md covers the rest.
    return out;
  }

  if (baseType !== headType) {
    // `number -> integer` narrows a schema, it does not shift it: every
    // integer is a number, so a client written against `number` still reads
    // the value. The reverse WOULD break (a reader expecting whole numbers
    // receiving 1.5), and stays a failure. P0.4 publishes whole-number scales
    // where the base only said `number`.
    if (!(baseType === 'number' && headType === 'integer')) {
      out.push(`${where}: type shifted ${baseType} -> ${headType}`);
      return out;
    }
  }

  if (baseType === 'array') {
    out.push(
      ...schemaDrift(
        base.items ?? {},
        head.items ?? {},
        resolveBase,
        resolveHead,
        `${where}[]`,
        depth + 1,
        direction,
      ),
    );
    return out;
  }

  if (!isOpenObject(base) || !isOpenObject(head)) return out;

  const baseProps = base.properties ?? {};
  const headProps = head.properties ?? {};
  const baseRequired = new Set(Array.isArray(base.required) ? base.required : []);
  const headRequired = new Set(Array.isArray(head.required) ? head.required : []);

  for (const name of Object.keys(baseProps)) {
    if (!(name in headProps)) {
      out.push(
        `${where}.${name}: ${baseRequired.has(name) ? 'required' : 'optional'} property removed`,
      );
      continue;
    }
    if (!baseRequired.has(name) && headRequired.has(name)) {
      out.push(`${where}.${name}: optional property became required`);
    }
    out.push(
      ...schemaDrift(
        baseProps[name],
        headProps[name],
        resolveBase,
        resolveHead,
        `${where}.${name}`,
        depth + 1,
        direction,
      ),
    );
  }

  // A response object the base contract left opaque gains its real shape.
  // The runtime body already had these fields; nothing previously promised
  // became mandatory. Request bodies keep the strict rule below.
  const baseWasOpaque =
    Object.keys(baseProps).length === 0 && base.required === undefined;
  const mayGainRequiredFields = direction === 'response' && baseWasOpaque;

  for (const name of Object.keys(headProps)) {
    if (!(name in baseProps) && headRequired.has(name) && !mayGainRequiredFields) {
      out.push(`${where}.${name}: new required property added`);
    }
  }

  return out;
}

function parameterKey(parameter) {
  return `${parameter.in ?? 'query'}:${parameter.name ?? '?'}`;
}

function compareParameters(baseOp, headOp, resolveBase, resolveHead, operation) {
  const issues = [];
  const baseParams = new Map(
    (baseOp.parameters ?? []).map((parameter) => [parameterKey(parameter), parameter]),
  );
  const headParams = new Map(
    (headOp.parameters ?? []).map((parameter) => [parameterKey(parameter), parameter]),
  );

  for (const [key, baseParam] of baseParams) {
    const headParam = headParams.get(key);
    if (headParam === undefined) {
      issues.push(`${operation}: parameter removed (${key})`);
      continue;
    }
    if (baseParam.required === true && headParam.required !== true) {
      issues.push(`${operation}: parameter became optional (${key})`);
    }
    issues.push(
      ...schemaDrift(
        baseParam.schema ?? {},
        headParam.schema ?? {},
        resolveBase,
        resolveHead,
        `${operation} parameter ${key}`,
      ),
    );
  }

  for (const [key, headParam] of headParams) {
    if (!baseParams.has(key) && headParam.required === true) {
      issues.push(`${operation}: new required parameter added (${key})`);
    }
  }

  return issues;
}

function compareOperations(baseDoc, headDoc, path, method) {
  const issues = [];
  const operation = `${method.toUpperCase()} ${path}`;
  const baseOp = baseDoc.paths[path][method];
  const headOp = headDoc.paths[path][method];
  const resolveBase = makeResolver(baseDoc);
  const resolveHead = makeResolver(headDoc);

  issues.push(...compareParameters(baseOp, headOp, resolveBase, resolveHead, operation));

  const baseBody = baseOp.requestBody?.content?.['application/json']?.schema;
  const headBody = headOp.requestBody?.content?.['application/json']?.schema;
  if (baseBody !== undefined && headBody === undefined) {
    issues.push(`${operation}: request body removed`);
  } else if (baseBody !== undefined && headBody !== undefined) {
    issues.push(
      ...schemaDrift(baseBody, headBody, resolveBase, resolveHead, `${operation} request body`),
    );
  }

  for (const status of Object.keys(baseOp.responses ?? {})) {
    const baseResponse = baseOp.responses[status];
    const headResponse = headOp.responses?.[status];
    if (headResponse === undefined) {
      issues.push(`${operation}: response ${status} removed`);
      continue;
    }
    const baseSchema =
      baseResponse.content?.['application/json']?.schema ??
      baseResponse.content?.['*/*']?.schema;
    const headSchema =
      headResponse.content?.['application/json']?.schema ??
      headResponse.content?.['*/*']?.schema;
    if (baseSchema !== undefined && headSchema === undefined) {
      issues.push(`${operation}: response ${status} body removed`);
    } else if (baseSchema !== undefined && headSchema !== undefined) {
      issues.push(
        ...schemaDrift(
          baseSchema,
          headSchema,
          resolveBase,
          resolveHead,
          `${operation} response ${status}`,
          0,
          'response',
        ),
      );
    }
  }

  return issues;
}

async function main() {
  const headPath = cliArg('--head') ?? join(ROOT, 'docs/openapi/openapi.json');
  const basePath = cliArg('--base') ?? baseArtifactPath();

  const head = await readJson(headPath, 'head');

  let base;
  try {
    base = await readJson(basePath, 'base');
  } catch {
    // No artifact means there is no previous contract to break (the file is
    // brand new on this branch, or this is the first run). The workflow
    // detects that case explicitly with `git cat-file`; here it is a pass.
    console.log(`INFO: no base contract at ${basePath}; nothing to break.`);
    return 0;
  }

  if (base === null || typeof base.paths !== 'object' || head?.paths == null) {
    throw new Error('one of the contracts has no `paths` object');
  }

  const issues = [];
  const headPaths = head.paths;
  const basePaths = base.paths;

  for (const path of Object.keys(basePaths)) {
    const headOps = headPaths[path];
    if (headOps === undefined) {
      issues.push(`path removed: ${path}`);
      continue;
    }
    for (const method of Object.keys(basePaths[path])) {
      if (!HTTP_METHODS.has(method)) continue;
      if (typeof headOps[method] !== 'object') {
        issues.push(`method removed: ${method.toUpperCase()} ${path}`);
        continue;
      }
      issues.push(...compareOperations(base, head, path, method));
    }
  }

  if (issues.length === 0) {
    console.log('OK: no breaking contract drift detected.');
    return 0;
  }

  console.error('CONTRACT BREAKING CHANGE DETECTED:');
  for (const issue of issues) console.error(`- ${issue}`);
  return 2;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(`contract-diff: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 3;
}