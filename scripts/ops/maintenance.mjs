#!/usr/bin/env node
/**
 * scripts/ops/maintenance.mjs — retention sweep for ONE service database
 * (docs/tasks/m6.md M6.4).
 *
 * The tables it prunes are the platform's structural ones (03-common-tables.md):
 * `outbox_events` rows already published, `processed_messages` older than the
 * dedupe horizon, expired `idempotency_keys`, and — in the auth database only —
 * expired `refresh_tokens` and old `auth_events`. The notification database
 * also drops SENT/FAILED delivery-ledger rows past its retention window (never
 * QUEUED or SUPPRESSED rows) and disabled device rows that were not refreshed
 * for its inactive-device window. Every service database has the first three,
 * so the same script runs everywhere with the service's own DATABASE_URL and
 * skips a table it does not have.
 *
 * The inventory database additionally sweeps image objects under the `items/`
 * and `categories/` prefixes that are older than the grace window and whose
 * key is not referenced by any `items.image_key` or `item_categories.image_key`
 * row (cancelled uploads, failed attaches, or a best-effort delete that did
 * not reach MinIO). Only the inventory image gets the MinIO environment and
 * network path for this flag; other databases skip it. The sweep is MinIO
 * only: when inventory uses Supabase Storage, unreferenced objects are
 * removed from the Supabase dashboard instead.
 *
 *   node scripts/ops/maintenance.mjs --outbox-days=30 --processed-days=14 --idempotency
 *   node scripts/ops/maintenance.mjs --refresh-tokens --auth-events-days=90
 *   node scripts/ops/maintenance.mjs --notifications-days=90 --inactive-devices-days=30
 *   node scripts/ops/maintenance.mjs --prune-item-images-hours=24
 *   node scripts/ops/maintenance.mjs --outbox-days=30 --dry-run
 *
 * Deletes run in bounded batches (5000 rows) so a first run on a large table
 * does not hold one long transaction; each batch is its own statement.
 *
 * Exit codes: 0 swept (or nothing to do), 2 required configuration is missing,
 * 64 bad usage, 1 the database or object store refused the statement.
 */
import { DeleteObjectsCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import pg from 'pg';

const USAGE =
  'usage: maintenance.mjs [--outbox-days=N] [--processed-days=N] ' +
  '[--idempotency] [--refresh-tokens] [--auth-events-days=N] ' +
  '[--notifications-days=N] [--inactive-devices-days=N] ' +
  '[--prune-item-images-hours=N] [--dry-run]';

const options = {
  outboxDays: undefined,
  processedDays: undefined,
  idempotency: false,
  refreshTokens: false,
  authEventsDays: undefined,
  notificationsDays: undefined,
  inactiveDevicesDays: undefined,
  pruneItemImagesHours: undefined,
  dryRun: false,
};

function fail(code, message) {
  console.error(`maintenance: ${message}`);
  process.exit(code);
}

for (const arg of process.argv.slice(2)) {
  const match = /^--([a-z-]+)(?:=(.*))?$/.exec(arg);
  if (match === null) fail(64, USAGE);
  const name = match[1];
  const raw = match[2];
  switch (name) {
    case 'outbox-days':
    case 'processed-days':
    case 'auth-events-days':
    case 'notifications-days':
    case 'inactive-devices-days': {
      const days = Number(raw);
      if (!Number.isInteger(days) || days < 1) {
        fail(64, `--${name} needs a positive integer, got ${String(raw)}`);
      }
      if (name === 'outbox-days') options.outboxDays = days;
      if (name === 'processed-days') options.processedDays = days;
      if (name === 'auth-events-days') options.authEventsDays = days;
      if (name === 'notifications-days') options.notificationsDays = days;
      if (name === 'inactive-devices-days') options.inactiveDevicesDays = days;
      break;
    }
    case 'prune-item-images-hours': {
      const hours = Number(raw);
      if (!Number.isInteger(hours) || hours < 1) {
        fail(64, `--${name} needs a positive integer, got ${String(raw)}`);
      }
      options.pruneItemImagesHours = hours;
      break;
    }
    case 'idempotency':
      options.idempotency = true;
      break;
    case 'refresh-tokens':
      options.refreshTokens = true;
      break;
    case 'dry-run':
      options.dryRun = true;
      break;
    default:
      fail(64, `unknown option --${name}`);
  }
}

if (
  options.outboxDays === undefined &&
  options.processedDays === undefined &&
  !options.idempotency &&
  !options.refreshTokens &&
  options.authEventsDays === undefined &&
  options.notificationsDays === undefined &&
  options.inactiveDevicesDays === undefined &&
  options.pruneItemImagesHours === undefined
) {
  fail(64, USAGE);
}

const url = process.env.DATABASE_URL;
if (!url) fail(2, 'DATABASE_URL is not set');

if (options.pruneItemImagesHours !== undefined) {
  for (const name of ['MINIO_ENDPOINT', 'MINIO_ACCESS_KEY', 'MINIO_SECRET_KEY']) {
    if (!process.env[name]?.trim()) {
      fail(
        2,
        `${name} is not set (the orphan image sweep is MinIO-only; ` +
          'Supabase Storage objects are removed from the dashboard)',
      );
    }
  }
}

const BATCH_SIZE = 5000;
const IMAGE_PREFIXES = ['items/', 'categories/'];
const IMAGE_DEFAULT_BUCKET = 'bkdash-item-images';
const IMAGE_LIST_BATCH_SIZE = 1000;
const client = new pg.Client({
  connectionString: url,
  application_name: 'bkdash-maintenance',
});

/** True when this database has the table (services differ). */
async function tableExists(table) {
  const { rows } = await client.query('SELECT to_regclass($1) IS NOT NULL AS present', [
    `public.${table}`,
  ]);
  return rows[0].present;
}

function isMissingBucket(error) {
  if (typeof error !== 'object' || error === null) return false;
  return error.name === 'NoSuchBucket' || error.$metadata?.httpStatusCode === 404;
}

/**
 * Lists image objects under `items/` and `categories/`, drops candidates
 * younger than the grace window (an upload may still be waiting to be
 * attached), and deletes only keys that no `items.image_key` or
 * `item_categories.image_key` references. References are re-read per delete
 * batch, immediately before the delete, so the window in which an operator
 * could attach a stale key is as small as practical.
 */
async function pruneOrphanImages() {
  const bucket = process.env.MINIO_BUCKET?.trim() || IMAGE_DEFAULT_BUCKET;
  const s3 = new S3Client({
    region: 'us-east-1',
    endpoint: process.env.MINIO_ENDPOINT.trim(),
    forcePathStyle: true,
    credentials: {
      accessKeyId: process.env.MINIO_ACCESS_KEY.trim(),
      secretAccessKey: process.env.MINIO_SECRET_KEY.trim(),
    },
  });
  const cutoff = new Date(Date.now() - options.pruneItemImagesHours * 60 * 60 * 1000);
  const candidates = [];
  let scanned = 0;
  try {
    for (const prefix of IMAGE_PREFIXES) {
      let continuationToken;
      do {
        const page = await s3.send(
          new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: prefix,
            ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
          }),
        );
        for (const object of page.Contents ?? []) {
          if (typeof object.Key !== 'string' || !object.Key.startsWith(prefix)) {
            continue;
          }
          scanned += 1;
          if (
            object.LastModified instanceof Date &&
            object.LastModified.getTime() < cutoff.getTime()
          ) {
            candidates.push(object.Key);
          }
        }
        continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (continuationToken);
    }
  } catch (error) {
    if (isMissingBucket(error)) {
      return {
        objectStore: 'item-images',
        bucket,
        skipped: 'bucket does not exist',
      };
    }
    throw error;
  }

  let referenced = 0;
  let deleted = 0;
  for (let index = 0; index < candidates.length; index += IMAGE_LIST_BATCH_SIZE) {
    const chunk = candidates.slice(index, index + IMAGE_LIST_BATCH_SIZE);
    const { rows } = await client.query(
      'SELECT DISTINCT image_key FROM items WHERE image_key = ANY($1::text[]) ' +
        'UNION ' +
        'SELECT DISTINCT image_key FROM item_categories WHERE image_key = ANY($1::text[])',
      [chunk],
    );
    const referencedInChunk = new Set(rows.map((row) => row.image_key));
    referenced += referencedInChunk.size;
    const orphans = chunk.filter((key) => !referencedInChunk.has(key));
    if (orphans.length === 0 || options.dryRun) continue;

    const result = await s3.send(
      new DeleteObjectsCommand({
        Bucket: bucket,
        Delete: { Objects: orphans.map((Key) => ({ Key })), Quiet: true },
      }),
    );
    const errors = result.Errors ?? [];
    if (errors.length > 0) {
      throw new Error(
        `failed to delete ${errors.length} image object(s): ` +
          errors
            .slice(0, 5)
            .map((entry) => entry.Key ?? 'unknown')
            .join(', '),
      );
    }
    deleted += orphans.length;
  }
  const summary = {
    objectStore: 'item-images',
    bucket,
    scanned,
    candidates: candidates.length,
    referenced,
  };
  return options.dryRun
    ? { ...summary, wouldDelete: candidates.length - referenced }
    : { ...summary, deleted };
}

/** Deletes matching rows in batches; returns the count (or a dry-run count). */
async function purge(table, where, params) {
  if (!(await tableExists(table))) {
    return { table, skipped: 'table not in this database' };
  }
  if (options.dryRun) {
    const { rows } = await client.query(
      `SELECT count(*)::int AS n FROM ${table} WHERE ${where}`,
      params,
    );
    return { table, wouldDelete: rows[0].n };
  }
  let deleted = 0;
  for (;;) {
    const { rows } = await client.query(
      `DELETE FROM ${table} WHERE ctid IN (` +
        `SELECT ctid FROM ${table} WHERE ${where} LIMIT $${params.length + 1}` +
        `) RETURNING 1`,
      [...params, BATCH_SIZE],
    );
    deleted += rows.length;
    if (rows.length < BATCH_SIZE) break;
  }
  return { table, deleted };
}

async function main() {
  await client.connect();
  const results = [];
  try {
    if (options.outboxDays !== undefined) {
      results.push(
        await purge(
          'outbox_events',
          "published_at IS NOT NULL AND published_at < now() - ($1::int * interval '1 day')",
          [options.outboxDays],
        ),
      );
    }
    if (options.processedDays !== undefined) {
      results.push(
        await purge('processed_messages', "processed_at < now() - ($1::int * interval '1 day')", [
          options.processedDays,
        ]),
      );
    }
    if (options.idempotency) {
      results.push(await purge('idempotency_keys', 'expires_at < now()', []));
    }
    if (options.refreshTokens) {
      results.push(await purge('refresh_tokens', 'expires_at < now()', []));
    }
    if (options.authEventsDays !== undefined) {
      results.push(
        await purge('auth_events', "created_at < now() - ($1::int * interval '1 day')", [
          options.authEventsDays,
        ]),
      );
    }
    if (options.notificationsDays !== undefined) {
      // Only terminal rows: QUEUED is in flight and SUPPRESSED records a
      // deliberate opt-out decision that is useful for support history.
      // The (status, created_at) index keeps the batched delete bounded.
      results.push(
        await purge(
          'notifications',
          "status IN ('SENT', 'FAILED') AND created_at < now() - ($1::int * interval '1 day')",
          [options.notificationsDays],
        ),
      );
    }
    if (options.inactiveDevicesDays !== undefined) {
      // Disabled devices are dead tokens (or explicit opt-outs); they are
      // pruned only after staying disabled and un-refreshed for the window,
      // so a re-registration always gets a chance to re-enable the row first.
      results.push(
        await purge(
          'devices',
          "push_enabled = false AND updated_at < now() - ($1::int * interval '1 day')",
          [options.inactiveDevicesDays],
        ),
      );
    }
    if (options.pruneItemImagesHours !== undefined) {
      results.push(await pruneOrphanImages());
    }
  } finally {
    await client.end();
  }

  const database = new URL(url).pathname.replace(/^\//, '');
  console.log(JSON.stringify({ database, dryRun: options.dryRun, results }, null, 2));
}

main().catch((error) => {
  fail(1, error instanceof Error ? error.message : String(error));
});
