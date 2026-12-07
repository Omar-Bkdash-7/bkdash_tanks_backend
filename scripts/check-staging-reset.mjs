#!/usr/bin/env node
/**
 * scripts/check-staging-reset.mjs - the P0.9 reset watchdog.
 *
 * The nightly reset writes `staging:reset:last-success` only after migrations,
 * seeds and the account/go-live seed succeed, and `staging:reset:last-failure`
 * with the timestamp and reason on a caught failure. This hourly Job reads
 * both and fails (so its own failed CronJob is visible) when:
 *
 *   - the last failure is newer than the last success, or
 *   - no success is recorded, or
 *   - the last success is older than STAGING_RESET_MAX_AGE_HOURS (a missed or
 *     killed run never wrote a marker).
 *
 * When STAGING_ALERT_WEBHOOK_URL is set (add it to `bkdash-infra`), the same
 * message is POSTed as JSON, which is the push alert in a cluster that has no
 * Alertmanager. Without it the failed watchdog Job in `bkdash-staging` is the
 * signal, exactly as the dashboards are the rest of this stage's alerting.
 *
 * Environment:
 *   REDIS_HOST, REDIS_PORT, REDIS_PASSWORD
 *   STAGING_RESET_MAX_AGE_HOURS  default 25
 *   STAGING_ALERT_WEBHOOK_URL    optional JSON webhook (Slack-compatible text)
 *   STAGING_RESET_NAME           label in the message (default staging-reset)
 */

import { withRedis } from './lib/redis-client.mjs';

const LAST_SUCCESS_KEY = 'staging:reset:last-success';
const LAST_FAILURE_KEY = 'staging:reset:last-failure';

function fail(message) {
  console.error(`check-staging-reset: ${message}`);
  process.exit(2);
}

function parseTimestamp(value) {
  if (!value) return null;
  const first = String(value).trim().split(/\s+/)[0];
  const time = Date.parse(first);
  return Number.isNaN(time) ? null : time;
}

async function get(client, key) {
  const value = await client.command('GET', key);
  return value === null ? null : String(value);
}

async function alert(message, status) {
  console.error(`ALERT ${message}`);
  const webhook = (process.env.STAGING_ALERT_WEBHOOK_URL || '').trim();
  if (!webhook) {
    console.error(
      'check-staging-reset: no STAGING_ALERT_WEBHOOK_URL configured; ' +
        'the failed watchdog Job is the signal',
    );
    return;
  }
  try {
    const response = await fetch(webhook, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: `[bkdash staging] ${message}`,
        source: 'bkdash-staging-reset',
        severity: 'critical',
        reset: process.env.STAGING_RESET_NAME || 'staging-reset',
        lastSuccess: status.lastSuccess,
        lastFailure: status.lastFailure,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      console.error(
        `check-staging-reset: webhook answered ${response.status} ${response.statusText}`,
      );
    }
  } catch (error) {
    console.error(
      `check-staging-reset: webhook failed - ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

async function main() {
  const host = process.env.REDIS_HOST || 'redis';
  const port = Number(process.env.REDIS_PORT || 6379);
  const password = process.env.REDIS_PASSWORD || '';
  const maxAgeHours = Number(process.env.STAGING_RESET_MAX_AGE_HOURS || 25);
  if (!Number.isFinite(maxAgeHours) || maxAgeHours <= 0) {
    fail('STAGING_RESET_MAX_AGE_HOURS must be a positive number');
  }

  let status;
  try {
    status = await withRedis({ host, port, password }, async (client) => ({
      lastSuccess: await get(client, LAST_SUCCESS_KEY),
      lastFailure: await get(client, LAST_FAILURE_KEY),
    }));
  } catch (error) {
    fail(
      `cannot read the reset heartbeat from Redis ${host}:${port} - ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  const successAt = parseTimestamp(status.lastSuccess);
  const failureAt = parseTimestamp(status.lastFailure);
  const now = Date.now();
  let problem = null;

  if (failureAt !== null && (successAt === null || failureAt > successAt)) {
    problem =
      `the last reset failed at ${status.lastFailure}` +
      (status.lastSuccess ? ` (last success ${status.lastSuccess})` : '');
  } else if (successAt === null) {
    problem = 'no successful staging reset has been recorded';
  } else if (now - successAt > maxAgeHours * 3_600_000) {
    const age = ((now - successAt) / 3_600_000).toFixed(1);
    problem = `the last successful staging reset is ${age}h old (limit ${maxAgeHours}h) - a run was missed or killed`;
  }

  if (problem !== null) {
    await alert(problem, status);
    process.exit(1);
  }

  const age = ((now - successAt) / 3_600_000).toFixed(1);
  console.log(
    `check-staging-reset: healthy - last success ${status.lastSuccess} (${age}h ago)`,
  );
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : String(error));
});
