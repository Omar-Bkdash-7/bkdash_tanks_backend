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
 *   node scripts/ops/maintenance.mjs --outbox-days=30 --processed-days=14 --idempotency
 *   node scripts/ops/maintenance.mjs --refresh-tokens --auth-events-days=90
 *   node scripts/ops/maintenance.mjs --notifications-days=90 --inactive-devices-days=30
 *   node scripts/ops/maintenance.mjs --outbox-days=30 --dry-run
 *
 * Deletes run in bounded batches (5000 rows) so a first run on a large table
 * does not hold one long transaction; each batch is its own statement.
 *
 * Exit codes: 0 swept (or nothing to do), 2 DATABASE_URL is missing, 64 bad
 * usage, 1 the database refused the statement.
 */
import pg from 'pg';

const USAGE =
  'usage: maintenance.mjs [--outbox-days=N] [--processed-days=N] ' +
  '[--idempotency] [--refresh-tokens] [--auth-events-days=N] ' +
  '[--notifications-days=N] [--inactive-devices-days=N] [--dry-run]';

const options = {
  outboxDays: undefined,
  processedDays: undefined,
  idempotency: false,
  refreshTokens: false,
  authEventsDays: undefined,
  notificationsDays: undefined,
  inactiveDevicesDays: undefined,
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
  options.inactiveDevicesDays === undefined
) {
  fail(64, USAGE);
}

const url = process.env.DATABASE_URL;
if (!url) fail(2, 'DATABASE_URL is not set');

const BATCH_SIZE = 5000;
const client = new pg.Client({
  connectionString: url,
  application_name: 'bkdash-maintenance',
});

/** True when this database has the table (services differ). */
async function tableExists(table) {
  const { rows } = await client.query(
    'SELECT to_regclass($1) IS NOT NULL AS present',
    [`public.${table}`],
  );
  return rows[0].present;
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
        await purge(
          'processed_messages',
          "processed_at < now() - ($1::int * interval '1 day')",
          [options.processedDays],
        ),
      );
    }
    if (options.idempotency) {
      results.push(
        await purge('idempotency_keys', 'expires_at < now()', []),
      );
    }
    if (options.refreshTokens) {
      results.push(
        await purge('refresh_tokens', 'expires_at < now()', []),
      );
    }
    if (options.authEventsDays !== undefined) {
      results.push(
        await purge(
          'auth_events',
          "created_at < now() - ($1::int * interval '1 day')",
          [options.authEventsDays],
        ),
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
  } finally {
    await client.end();
  }

  const database = new URL(url).pathname.replace(/^\//, '');
  console.log(
    JSON.stringify({ database, dryRun: options.dryRun, results }, null, 2),
  );
}

main().catch((error) => {
  fail(
    1,
    error instanceof Error ? error.message : String(error),
  );
});
