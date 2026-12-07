#!/usr/bin/env node
/**
 * scripts/reset-staging.mjs - the P0.9 nightly reset.
 *
 * Staging data is disposable, so the reset drops and recreates the eight
 * service databases, clears Redis (sessions, grants, idempotency keys, rate
 * limits) and the staging mailbox (a stale OTP must not survive), then replays
 * the committed migrations and the idempotent seeds. Finally it runs
 * scripts/seed-staging.mjs so the roles/states the smoke needs exist again.
 *
 * Safety is deliberately blunt: the script refuses to run without
 * STAGING_RESET_CONFIRM=bkdash-staging. It is installed only in the staging
 * overlay's CronJob; it never knows a production connection string.
 *
 * Required environment (the staging CronJob wires every value):
 *
 *   POSTGRES_HOST, POSTGRES_PORT, POSTGRES_USER, POSTGRES_ROOT_PASSWORD
 *   <SVC>_DB_NAME / <SVC>_DB_USER / <SVC>_DB_PASSWORD  for the eight services
 *   REDIS_HOST, REDIS_PORT, REDIS_PASSWORD
 *   STAGING_MAILBOX_URL                              Mailpit-compatible API
 *   STAGING_BASE_URL                                 gateway origin for the seed
 *   STAGING_SEED_DOMAIN, STAGING_SEED_PHONE_BASE     seed identities
 *   BOOTSTRAP_ADMIN_EMAIL                            the ADMIN the seed signs in as
 *
 * Optional:
 *   STAGING_RESET_SERVICES  comma list (default: the eight service databases)
 *   STAGING_SEED=0          skip the account/go-live seed
 *   STAGING_GO_LIVE=0       skip the sample import inside the seed
 *   BASE_CURRENCY / SECONDARY_CURRENCY (default SYP/USD, matching the base)
 *
 * Exit status: 0 reset and seeds succeeded; non-zero the first failure.
 */

import { spawnSync } from 'node:child_process';
import pg from 'pg';
import { withRedis } from './lib/redis-client.mjs';

const SERVICES = [
  'auth',
  'inventory',
  'procurement',
  'production',
  'sales',
  'hr',
  'finance',
  'notification',
];

// Only these services have a Prisma seed command; the others are
// migrate-only, exactly like their migration Jobs.
const SEEDED_SERVICES = new Set(['auth', 'finance', 'inventory', 'sales']);

const LAST_SUCCESS_KEY = 'staging:reset:last-success';
const LAST_FAILURE_KEY = 'staging:reset:last-failure';

function fail(message) {
  throw new Error(message);
}

function identify(name) {
  return `"${String(name).replaceAll('"', '""')}"`;
}

function requireEnv(name) {
  const value = (process.env[name] ?? '').trim();
  if (!value) fail(`${name} is required`);
  return value;
}

function serviceConfig(service) {
  const upper = service.toUpperCase();
  const name = requireEnv(`${upper}_DB_NAME`);
  const user = requireEnv(`${upper}_DB_USER`);
  const password = requireEnv(`${upper}_DB_PASSWORD`);
  const url =
    process.env[`${upper}_DATABASE_URL`] ||
    `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}` +
      `@${process.env.POSTGRES_HOST || 'postgres'}:${process.env.POSTGRES_PORT || '5432'}` +
      `/${encodeURIComponent(name)}`;
  return { service, name, user, password, url };
}

function selectedServices() {
  const configured = (process.env.STAGING_RESET_SERVICES ?? '')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  if (configured.length === 0) return SERVICES;
  const unknown = configured.filter((service) => !SERVICES.includes(service));
  if (unknown.length > 0) {
    fail(`STAGING_RESET_SERVICES names unknown service(s): ${unknown.join(', ')}`);
  }
  return SERVICES.filter((service) => configured.includes(service));
}

function run(command, args, env) {
  console.log(`reset-staging: ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, {
    stdio: 'inherit',
    env,
  });
  if (result.error) fail(`${command} could not start: ${result.error.message}`);
  if (result.status !== 0) {
    fail(`${command} ${args.join(' ')} failed with exit ${result.status}`);
  }
}

// ---------------------------------------------------------------------------
// Redis
// ---------------------------------------------------------------------------

function redis(host, port, password, callback) {
  return withRedis({ host, port, password }, callback);
}

// ---------------------------------------------------------------------------
// The reset
// ---------------------------------------------------------------------------

async function clearRedis() {
  const host = process.env.REDIS_HOST || 'redis';
  const port = Number(process.env.REDIS_PORT || 6379);
  const password = requireEnv('REDIS_PASSWORD');
  await redis(host, port, password, async (client) => {
    await client.command('FLUSHALL');
    console.log('reset-staging: Redis cleared');
  });
}

async function clearMailbox() {
  const url = requireEnv('STAGING_MAILBOX_URL').replace(/\/+$/, '');
  const response = await fetch(`${url}/api/v1/messages`, {
    method: 'DELETE',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    fail(`mailbox clear answered ${response.status} ${response.statusText}`);
  }
  console.log(`reset-staging: mailbox cleared (${url})`);
}

async function resetDatabases(services) {
  const host = process.env.POSTGRES_HOST || 'postgres';
  const port = Number(process.env.POSTGRES_PORT || 5432);
  const user = process.env.POSTGRES_USER || 'postgres';
  const password = requireEnv('POSTGRES_ROOT_PASSWORD');

  const client = new pg.Client({
    host,
    port,
    user,
    password,
    database: 'postgres',
  });
  await client.connect();
  try {
    for (const service of services) {
      const { name, user: owner } = serviceConfig(service);
      await client.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [name],
      );
      // FORCE (PostgreSQL 13+) closes a connection that arrived between the
      // terminate and the drop; staging has no long-lived analytics session
      // that may veto its own reset.
      await client.query(`DROP DATABASE IF EXISTS ${identify(name)} WITH (FORCE)`);
      await client.query(
        `CREATE DATABASE ${identify(name)} OWNER ${identify(owner)}`,
      );
      // The bootstrap init script revokes PUBLIC CONNECT; a database created
      // by this script has to get the same treatment or a reset would be a
      // quiet grant escalation.
      await client.query(
        `REVOKE CONNECT ON DATABASE ${identify(name)} FROM PUBLIC`,
      );
      await client.query(
        `GRANT CONNECT ON DATABASE ${identify(name)} TO ${identify(owner)}`,
      );
      console.log(`reset-staging: database ${name} recreated (owner ${owner})`);
    }
  } finally {
    await client.end();
  }
}

function migrateAndSeed(services) {
  const childEnv = {
    ...process.env,
    BASE_CURRENCY: process.env.BASE_CURRENCY || 'SYP',
    SECONDARY_CURRENCY: process.env.SECONDARY_CURRENCY || 'USD',
  };
  for (const service of services) {
    const { url } = serviceConfig(service);
    childEnv[`${service.toUpperCase()}_DATABASE_URL`] = url;
  }

  run(
    process.execPath,
    ['scripts/prisma-loop.mjs', 'migrate-deploy', ...services],
    childEnv,
  );
  const seeded = services.filter((service) => SEEDED_SERVICES.has(service));
  if (seeded.length > 0) {
    run(process.execPath, ['scripts/prisma-loop.mjs', 'db-seed', ...seeded], childEnv);
  }
  return childEnv;
}

async function waitForGateway() {
  const base = (process.env.STAGING_BASE_URL || 'http://gateway:3000').replace(
    /\/+$/,
    '',
  );
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/health`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (response.ok) {
        console.log(`reset-staging: gateway is healthy (${base})`);
        return;
      }
    } catch {
      // The pods reconnect to the recreated databases on their own; retry.
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  fail(`gateway ${base}/health did not answer 200 within 60s after the reset`);
}

async function runAccountSeed(childEnv) {
  if (process.env.STAGING_SEED === '0') {
    console.log('reset-staging: STAGING_SEED=0, skipping account/demo seed');
    return;
  }
  await waitForGateway();
  run(process.execPath, ['scripts/seed-staging.mjs'], childEnv);
}

async function record(host, port, password, key, value) {
  await redis(host, port, password, async (client) => {
    await client.command('SET', key, value);
  });
}

let redisHost = process.env.REDIS_HOST || 'redis';
let redisPort = Number(process.env.REDIS_PORT || 6379);
let redisPassword = '';
let services = [];

async function main() {
  if (process.env.STAGING_RESET_CONFIRM !== 'bkdash-staging') {
    fail('refusing to run without STAGING_RESET_CONFIRM=bkdash-staging');
  }
  if (process.env.NODE_ENV === 'production') {
    fail('refusing to run with NODE_ENV=production');
  }

  services = selectedServices();
  redisPassword = requireEnv('REDIS_PASSWORD');
  console.log(
    `reset-staging: starting ${new Date().toISOString()} for ${services.join(', ')}`,
  );

  await clearRedis();
  await clearMailbox();
  await resetDatabases(services);
  const childEnv = migrateAndSeed(services);
  await runAccountSeed(childEnv);

  await record(
    redisHost,
    redisPort,
    redisPassword,
    LAST_SUCCESS_KEY,
    new Date().toISOString(),
  );
  console.log(`reset-staging: success ${new Date().toISOString()}`);
}

main().catch(async (error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`reset-staging: FAILED - ${message}`);
  if (redisPassword) {
    await record(
      redisHost,
      redisPort,
      redisPassword,
      LAST_FAILURE_KEY,
      `${new Date().toISOString()} ${message}`.slice(0, 1000),
    ).catch(() => {});
  }
  process.exit(1);
});
