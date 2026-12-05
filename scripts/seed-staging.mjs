#!/usr/bin/env node
/**
 * scripts/seed-staging.mjs - the P0.9 idempotent staging seed.
 *
 * It signs in as the bootstrap ADMIN (the auth migration created it), then
 * creates the five functional STAFF accounts as PERMISSION SETS (the product
 * has ADMIN/STAFF/CUSTOMER, not five roles), the three customer states the
 * gate names, a disposable customer for the smoke's deletion step, and the
 * sample go-live dataset. Everything is read back: a rerun updates the same
 * rows and adds nothing.
 *
 * The account password does not exist: every sign-in is an OTP over the real
 * notification path into the staging mailbox. The code is read from Mailpit's
 * HTTP API, never from a fixed constant.
 *
 * Environment:
 *
 *   STAGING_BASE_URL      gateway origin (default http://gateway:3000)
 *   STAGING_MAILBOX_URL   Mailpit-compatible API (default http://mailpit:8025)
 *   STAGING_SEED_DOMAIN   email domain (default: the gateway host)
 *   STAGING_SEED_PHONE_BASE  E.164 prefix (default +964770000)
 *   ADMIN_EMAIL           the bootstrap ADMIN (default BOOTSTRAP_ADMIN_EMAIL)
 *   STAGING_GO_LIVE=0     skip the sample import
 *   GO_LIVE_DIR           sample folder (default scripts/go-live-samples)
 *
 * Exit status: 0 every account/state is as specified; 1 the first surprise.
 */

import { spawnSync } from 'node:child_process';

const BASE_URL = (
  process.env.STAGING_BASE_URL ||
  process.env.GATEWAY_URL ||
  'http://gateway:3000'
).replace(/\/+$/, '');
const MAILBOX_URL = (
  process.env.STAGING_MAILBOX_URL ||
  process.env.MAILPIT_URL ||
  'http://mailpit:8025'
).replace(/\/+$/, '');
const ADMIN_EMAIL = (
  process.env.ADMIN_EMAIL ||
  process.env.BOOTSTRAP_ADMIN_EMAIL ||
  ''
)
  .trim()
  .toLowerCase();
const DOMAIN =
  process.env.STAGING_SEED_DOMAIN || new URL(BASE_URL).hostname || 'localhost';
const PHONE_BASE = process.env.STAGING_SEED_PHONE_BASE || '+964770000';
const OTP_TIMEOUT_MS = Number(process.env.STAGING_OTP_TIMEOUT_SECONDS || 60) * 1000;

if (!ADMIN_EMAIL) {
  console.error(
    'seed-staging: ADMIN_EMAIL (or BOOTSTRAP_ADMIN_EMAIL) is required',
  );
  process.exit(1);
}
if (!/^\+[1-9]\d{1,14}$/.test(PHONE_BASE)) {
  console.error('seed-staging: STAGING_SEED_PHONE_BASE must be E.164');
  process.exit(1);
}

const STAFF = [
  {
    key: 'sales',
    name: 'Staging Sales',
    permissions: [
      'sales:read',
      'sales:write',
      'sales:confirm',
      'sales:pay',
      'sales:void',
      'sales:override-credit',
      'sales:override-price',
    ],
  },
  {
    key: 'warehouse',
    name: 'Staging Warehouse',
    permissions: [
      'inventory:read',
      'inventory:write',
      'inventory:adjust',
      'procurement:read',
      'procurement:write',
      'procurement:pay',
    ],
  },
  {
    key: 'production',
    name: 'Staging Production',
    permissions: ['production:read', 'production:write', 'inventory:read'],
  },
  {
    key: 'hr',
    name: 'Staging HR Payroll',
    permissions: ['hr:read', 'hr:write', 'payroll:approve', 'payroll:pay'],
  },
  {
    key: 'finance',
    name: 'Staging Finance',
    permissions: [
      'finance:read',
      'finance:write',
      'rates:write',
      'reports:read',
      'costs:read',
    ],
  },
];

const CUSTOMERS = [
  { key: 'pending', name: 'Staging Customer Pending', status: 'PENDING_APPROVAL' },
  { key: 'active', name: 'Staging Customer Active', status: 'ACTIVE' },
  { key: 'blocked', name: 'Staging Customer Blocked', status: 'BLOCKED' },
  { key: 'disposable', name: 'Staging Customer Disposable', status: 'ACTIVE' },
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function die(message) {
  console.error(`seed-staging: ${message}`);
  process.exit(1);
}

function accountEmail(key) {
  return `staging.${key}@${DOMAIN}`.toLowerCase();
}

function accountPhone(suffix) {
  const phone = `${PHONE_BASE}${suffix}`;
  if (!/^\+[1-9]\d{1,14}$/.test(phone)) {
    die(`generated phone ${phone} is not E.164; check STAGING_SEED_PHONE_BASE`);
  }
  return phone;
}

async function request(method, path, body, token) {
  const headers = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${BASE_URL}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  return { status: response.status, data, text };
}

function expect(result, statuses, what) {
  if (!statuses.includes(result.status)) {
    die(
      `${what}: expected ${statuses.join('/')}, got ${result.status} - ${result.text}`,
    );
  }
  return result.data;
}

async function searchMessages(email) {
  const response = await fetch(
    `${MAILBOX_URL}/api/v1/search?query=${encodeURIComponent(`to:${email}`)}`,
    { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) },
  );
  if (!response.ok) {
    die(
      `mailbox search for ${email}: ${response.status} ${response.statusText}`,
    );
  }
  return response.json();
}

async function message(id) {
  const response = await fetch(`${MAILBOX_URL}/api/v1/message/${id}`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    die(`mailbox message ${id}: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

function createdTime(summary) {
  const time = Date.parse(summary?.Created ?? summary?.created ?? '');
  return Number.isNaN(time) ? 0 : time;
}

async function waitForOtp(email) {
  const deadline = Date.now() + OTP_TIMEOUT_MS;
  // A rerun without the nightly reset can find an older code in the mailbox;
  // only this request's mail is a valid answer, newest first.
  const since = Date.now() - 10_000;
  while (Date.now() < deadline) {
    const list = await searchMessages(email);
    const messages = Array.isArray(list.messages) ? [...list.messages] : [];
    messages.sort((left, right) => createdTime(right) - createdTime(left));
    const first =
      messages.find((candidate) => createdTime(candidate) >= since) ??
      messages[0];
    if (first?.ID) {
      const mail = await message(first.ID);
      const haystack = `${mail.Subject ?? ''}\n${mail.Text ?? ''}\n${mail.HTML ?? ''}`;
      const match =
        haystack.match(/code is[:\s]+(\d{4,10})/i) ||
        haystack.match(/\b(\d{6})\b/);
      if (match) return match[1];
    }
    await sleep(2_000);
  }
  die(
    `no login code for ${email} within ${OTP_TIMEOUT_MS / 1000}s ` +
      '(is notification healthy and the mailbox reachable?)',
  );
}

async function login(email, expectedRole) {
  expect(
    await request('POST', '/v1/auth/otp/request', { email }),
    [202],
    `otp request for ${email}`,
  );
  const code = await waitForOtp(email);
  const verified = expect(
    await request('POST', '/v1/auth/otp/verify', { email, code }),
    [200],
    `otp verify for ${email}`,
  );
  if (!verified?.accessToken) {
    die(`verify for ${email} answered no accessToken`);
  }
  const claims = expect(
    await request('GET', '/v1/auth/me', undefined, verified.accessToken),
    [200],
    `/v1/auth/me for ${email}`,
  );
  if (claims?.role !== expectedRole) {
    die(
      `${email} signed in as '${claims?.role}', expected '${expectedRole}'`,
    );
  }
  return { token: verified.accessToken, claims };
}

function sameSet(left, right) {
  const a = [...left].sort();
  const b = [...right].sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

async function findUser(adminToken, email) {
  let offset = 0;
  for (;;) {
    const page = expect(
      await request(
        'GET',
        `/v1/users?limit=100&offset=${offset}`,
        undefined,
        adminToken,
      ),
      [200],
      'list users',
    );
    const user = page.users.find(
      (candidate) => candidate.email.toLowerCase() === email,
    );
    if (user) return user;
    offset += page.users.length;
    if (offset >= page.total || page.users.length === 0) return null;
  }
}

async function ensureStaff(definition, adminToken) {
  const email = accountEmail(`staff.${definition.key}`);
  const phone = accountPhone(`1${STAFF.indexOf(definition) + 1}01`);
  let user = await findUser(adminToken, email);

  if (!user) {
    const created = await request(
      'POST',
      '/v1/users',
      {
        email,
        phone,
        fullName: definition.name,
        role: 'STAFF',
        locale: 'en',
        permissions: definition.permissions,
      },
      adminToken,
    );
    if (created.status !== 201) {
      die(
        `create STAFF ${email}: expected 201, got ${created.status} - ${created.text}`,
      );
    }
    user = await findUser(adminToken, email);
    if (!user) die(`created STAFF ${email} is not in the user list yet`);
  }

  if (user.role !== 'STAFF') {
    die(`${email} exists with role ${user.role}; refusing to rewrite it`);
  }
  if (user.status === 'SUSPENDED') {
    die(`${email} is SUSPENDED; decide whether to reactivate it before seeding`);
  }

  const applied = expect(
    await request(
      'PATCH',
      `/v1/users/${user.id}/permissions`,
      { permissions: definition.permissions },
      adminToken,
    ),
    [200],
    `set permissions for ${email}`,
  );
  if (!sameSet(applied.permissions, definition.permissions)) {
    die(`${email} permissions did not round-trip`);
  }

  // First successful OTP moves a created account from PENDING to ACTIVE and
  // re-resolves the claims, which is also the proof the set above is live.
  const session = await login(email, 'STAFF');
  if (!sameSet(session.claims.permissions, definition.permissions)) {
    die(
      `${email} token permissions differ: ` +
        `${JSON.stringify(session.claims.permissions)}`,
    );
  }
  console.log(
    `seed-staging: STAFF ${email} (${definition.permissions.length} permissions)`,
  );
  return { email, user, session };
}

async function findCustomer(adminToken, email) {
  const result = expect(
    await request(
      'GET',
      `/v1/customers?search=${encodeURIComponent(email)}&includeMerged=true&limit=50`,
      undefined,
      adminToken,
    ),
    [200],
    `search customer ${email}`,
  );
  return (
    result.customers.find(
      (customer) =>
        customer.email?.toLowerCase() === email && customer.status !== 'MERGED',
    ) ?? null
  );
}

async function waitForCustomer(adminToken, email) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const customer = await findCustomer(adminToken, email);
    if (customer) return customer;
    await sleep(2_000);
  }
  die(`sales customer for ${email} did not appear within 60s`);
}

async function approve(adminToken, customerId) {
  const result = expect(
    await request(
      'POST',
      `/v1/customers/${customerId}/approve`,
      { type: 'RETAIL', locale: 'en' },
      adminToken,
    ),
    [200],
    `approve customer ${customerId}`,
  );
  return result.customer;
}

async function setCustomerStatus(adminToken, customerId, status) {
  const result = expect(
    await request(
      'PATCH',
      `/v1/customers/${customerId}`,
      { status },
      adminToken,
    ),
    [200],
    `set customer ${customerId} to ${status}`,
  );
  return result.customer;
}

async function ensureCustomer(definition, index, adminToken) {
  const email = accountEmail(`customer.${definition.key}`);
  const phone = accountPhone(`2${index + 1}01`);
  let customer = await findCustomer(adminToken, email);

  if (!customer) {
    const registered = await request('POST', '/v1/auth/register', {
      email,
      phone,
      fullName: definition.name,
      locale: 'en',
    });
    if (registered.status !== 201 && registered.status !== 409) {
      die(
        `register ${email}: expected 201/409, got ${registered.status} - ${registered.text}`,
      );
    }
    customer = await waitForCustomer(adminToken, email);
  }

  // Log in BEFORE the staff decision: the PENDING -> ACTIVE auth event updates
  // an ACTIVE/BLOCKED sales customer, so blocking before activation would race
  // a late event. Let activation settle first.
  const session = await login(email, 'CUSTOMER');
  await sleep(2_000);

  if (customer.status === 'PENDING_APPROVAL' && definition.status !== 'PENDING_APPROVAL') {
    customer = await approve(adminToken, customer.id);
  }
  if (customer.status !== definition.status) {
    customer = await setCustomerStatus(adminToken, customer.id, definition.status);
  }

  // The activation event may still land after the block; re-assert until the
  // status is stable across two reads.
  if (definition.status === 'BLOCKED') {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await sleep(1_500);
      const current = expect(
        await request('GET', `/v1/customers/${customer.id}`, undefined, adminToken),
        [200],
        `read customer ${customer.id}`,
      ).customer;
      if (current.status !== 'BLOCKED') {
        customer = await setCustomerStatus(adminToken, customer.id, 'BLOCKED');
      }
    }
  }

  const me = expect(
    await request('GET', '/v1/me', undefined, session.token),
    [200],
    `/v1/me for ${email}`,
  );
  if (me.provisioning !== 'READY') {
    die(`${email} provisioning is '${me.provisioning}', expected READY`);
  }
  if (me.customer?.status !== definition.status) {
    die(
      `${email} sales status is '${me.customer?.status}', expected '${definition.status}'`,
    );
  }

  console.log(`seed-staging: CUSTOMER ${email} (${definition.status})`);
  return { email, customer, session };
}

function runGoLive(adminToken) {
  if (process.env.STAGING_GO_LIVE === '0') {
    console.log('seed-staging: STAGING_GO_LIVE=0, skipping the sample import');
    return;
  }
  const dir = process.env.GO_LIVE_DIR || 'scripts/go-live-samples';
  const result = spawnSync(
    process.execPath,
    ['scripts/go-live.mjs', `--dir=${dir}`],
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        GATEWAY_URL: BASE_URL,
        MAILPIT_URL: MAILBOX_URL,
        ADMIN_EMAIL,
        GO_LIVE_TOKEN: adminToken,
        GO_LIVE_CURRENCIES:
          `${process.env.BASE_CURRENCY || 'SYP'},` +
          `${process.env.SECONDARY_CURRENCY || 'USD'}`,
      },
    },
  );
  if (result.error) die(`go-live could not start: ${result.error.message}`);
  if (result.status !== 0) die(`go-live exited ${result.status}`);
  console.log(`seed-staging: go-live samples imported from ${dir}`);
}

async function main() {
  console.log(`seed-staging: ${BASE_URL} (mailbox ${MAILBOX_URL})`);
  const admin = await login(ADMIN_EMAIL, 'ADMIN');
  console.log(`seed-staging: ADMIN ${ADMIN_EMAIL}`);

  for (const definition of STAFF) {
    await ensureStaff(definition, admin.token);
  }
  for (const [index, definition] of CUSTOMERS.entries()) {
    await ensureCustomer(definition, index, admin.token);
  }

  runGoLive(admin.token);
  console.log('seed-staging: success');
}

main().catch((error) => {
  die(error instanceof Error ? error.message : String(error));
});
