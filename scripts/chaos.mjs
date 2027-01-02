#!/usr/bin/env node
/**
 * scripts/chaos.mjs — the M6.8 chaos drill (docs/tasks/m6.md).
 *
 * Runs a mixed load against the platform on kind — production runs, orders
 * turned into invoices, payments and purchase invoices — while it deletes the
 * RabbitMQ pod, an inventory pod, the sales pod and restarts PostgreSQL. When
 * the load stops and the cluster has drained, it checks the invariants that
 * prove nothing was lost, duplicated or left half-applied:
 *
 *   1. no invoice is stuck in DRAFT/CONFIRMING, and every confirmed invoice
 *      has its COGS (the inventory reply arrived);
 *   2. no event was lost: no unpublished outbox row, every queue empty, no
 *      dead-lettered message, and one confirmed event per document;
 *   3. every confirmed invoice has exactly one SALE movement per invoice line
 *      and exactly one ledger entry — a retried message may not double-apply;
 *   4. stock_balances equals the sum of stock_movements, in quantity and value;
 *   5. the customer ledger equals invoices − payments − returns for the party.
 *
 * Requirements, same as the smoke walks:
 *
 *   npm run k8s:up
 *   kubectl -n bkdash port-forward svc/mailpit 8025:8025 &
 *   node scripts/chaos.mjs --rounds 3
 *
 * The load talks HTTP to the Gateway (GATEWAY_URL, default
 * http://localhost:8080, published by kind on port 80). The checks read the
 * databases through `kubectl exec postgres-0 -- psql`, so they see what the
 * services actually committed, not what an API returned.
 *
 * Exit codes: 0 every invariant held in every round, 1 an invariant broke
 * (the details are printed and the drill fails), 2 setup failed (no gateway,
 * no login code), 64 bad usage.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const USAGE = `usage: node scripts/chaos.mjs [--rounds=3] [--load=90] [--workers=3]
       [--fault-every=12] [--settle=300] [--apply-timeout=120]
       [--gateway=URL] [--mailpit=URL] [--namespace=NS] [--no-chaos]`;

function parseArgs(argv) {
  const options = {
    rounds: 3,
    // Long enough for all four faults and one repeat: the deck cycles.
    loadSeconds: 110,
    workers: 2,
    faultEverySeconds: 12,
    settleSeconds: 360,
    applyTimeoutSeconds: 120,
    // 127.0.0.1 rather than localhost: Node resolves localhost to ::1 first and
    // the port-forwards listen on IPv4 only.
    gateway: process.env.GATEWAY_URL || 'http://127.0.0.1:8080',
    mailpit: process.env.MAILPIT_URL || 'http://127.0.0.1:8025',
    namespace: process.env.NAMESPACE || 'bkdash',
    chaos: true,
  };
  const numbers = {
    '--rounds': 'rounds',
    '--load': 'loadSeconds',
    '--workers': 'workers',
    '--fault-every': 'faultEverySeconds',
    '--settle': 'settleSeconds',
    '--apply-timeout': 'applyTimeoutSeconds',
  };
  const strings = { '--gateway': 'gateway', '--mailpit': 'mailpit', '--namespace': 'namespace' };

  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      console.log(USAGE);
      process.exit(0);
    }
    if (arg === '--no-chaos') {
      options.chaos = false;
      continue;
    }
    const [name, raw] = arg.split('=');
    if (numbers[name]) {
      const value = Number(raw);
      if (!Number.isFinite(value) || value <= 0) fail(64, `${name} needs a positive number`);
      options[numbers[name]] = value;
    } else if (strings[name] && raw) {
      options[strings[name]] = raw.replace(/\/$/, '');
    } else {
      fail(64, `unknown argument ${arg}\n${USAGE}`);
    }
  }
  return options;
}

function fail(code, message) {
  console.error(`chaos: ${message}`);
  process.exit(code);
}

const config = parseArgs(process.argv.slice(2));
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'admin@bkdash.local';
const STAMP = String(Date.now()).slice(-7);
const DAY = new Date().toISOString().slice(0, 10);
const RUN_TAG = `chaos-${STAMP}`;
const startedAt = new Date().toISOString();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const now = () => new Date().toISOString().slice(11, 19);
const log = (...parts) => console.log(`[${now()}]`, ...parts);

function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}

function randomBetween(min, max) {
  return Math.floor(min + Math.random() * (max - min + 1));
}

/**
 * The id out of a create response. The controllers differ: some answer the
 * document itself, some wrap it (`{ item: … }`), so the walk looks for the
 * first UUID under any of the names a route uses for its id.
 */
function findId(value, ...names) {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const seen = new Set();
  const walk = (node) => {
    if (!node || typeof node !== 'object' || seen.has(node)) return '';
    seen.add(node);
    for (const name of names) {
      const candidate = node[name];
      if (typeof candidate === 'string' && uuid.test(candidate)) return candidate;
    }
    for (const child of Object.values(node)) {
      const found = walk(child);
      if (found) return found;
    }
    return '';
  };
  return walk(value);
}

/** The first string/number under `key` anywhere in a document snapshot. */
function findValue(value, key) {
  const seen = new Set();
  const walk = (node) => {
    if (!node || typeof node !== 'object' || seen.has(node)) return undefined;
    seen.add(node);
    if (typeof node[key] === 'string' || typeof node[key] === 'number') return node[key];
    for (const child of Object.values(node)) {
      const found = walk(child);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return walk(value);
}

// ---------------------------------------------------------------------------
// HTTP against the Gateway
// ---------------------------------------------------------------------------

const stats = {
  requests: { ok: 0, failed: 0 },
  docs: { orders: 0, invoices: 0, payments: 0, production: 0, purchases: 0 },
  unsettled: [],
  failures: [],
};

let token = '';

// The Gateway's general limit is 60 requests per user per minute (M1.8), and
// the drill is one user. Every call — including every poll — spends from a
// client-side budget a little under that, so the load measures the platform
// under faults rather than the throttler.
const budget = { next: 0, gapMs: Math.ceil(60000 / 50) };

async function spendRequestBudget() {
  const now = Date.now();
  const wait = Math.max(0, budget.next - now);
  budget.next = Math.max(now, budget.next) + budget.gapMs;
  if (wait > 0) await sleep(wait);
}

async function request(method, path, body, idempotencyKey) {
  await spendRequestBudget();
  const headers = { accept: 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  if (body !== undefined) headers['content-type'] = 'application/json';

  let text;
  let status;
  try {
    const response = await fetch(`${config.gateway}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    status = response.status;
    text = await response.text();
  } catch (error) {
    stats.requests.failed += 1;
    throw new Error(`${method} ${path} did not answer: ${error.message}`);
  }
  let json;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  if (status >= 200 && status < 300) stats.requests.ok += 1;
  else {
    stats.requests.failed += 1;
    if (stats.failures.length < 40) {
      stats.failures.push({ method, path, status, body: String(text).slice(0, 160) });
    }
  }
  return { status, json, text };
}

/** One retry for a transient answer: a pod is restarting under the load. */
async function call(method, path, body, key, attempts = 1) {
  let last;
  for (let attempt = 0; attempt <= attempts; attempt += 1) {
    try {
      const response = await request(method, path, body, key);
      if (response.status < 500 && response.status !== 429) return response;
      last = response;
    } catch (error) {
      last = error;
    }
    await sleep(randomBetween(500, 2000));
  }
  if (last instanceof Error) throw last;
  return last;
}

async function poll(label, read, done, timeoutSeconds) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await read();
      if (done(last)) return last;
    } catch {
      // The service is down: the read throws, the loop keeps trying.
    }
    await sleep(3000);
  }
  throw new Error(
    `${label} did not settle in ${timeoutSeconds}s (last: ${String(last).slice(0, 120)})`,
  );
}

// ---------------------------------------------------------------------------
// Login: the OTP is read from Mailpit, like scripts/smoke-m4.sh
// ---------------------------------------------------------------------------

async function newestMessageId() {
  const response = await fetch(
    `${config.mailpit}/api/v1/search?query=to%3A${encodeURIComponent(ADMIN_EMAIL)}`,
    {
      signal: AbortSignal.timeout(10000),
    },
  );
  if (!response.ok) throw new Error(`Mailpit answered ${response.status} at ${config.mailpit}`);
  const text = await response.text();
  const match = text.match(/"ID":"([^"]*)"/);
  return match ? match[1] : '';
}

async function signIn() {
  const before = await newestMessageId();
  const deadline = Date.now() + 180000;
  let messageId = '';
  while (!messageId) {
    const response = await call('POST', '/v1/auth/otp/request', { email: ADMIN_EMAIL });
    if (response.status !== 202 && response.status !== 429 && response.status !== 200) {
      fail(
        2,
        `the OTP request answered ${response.status}: ${String(response.text).slice(0, 160)}`,
      );
    }
    const waitUntil = Date.now() + 25000;
    while (Date.now() < waitUntil) {
      const candidate = await newestMessageId().catch(() => '');
      if (candidate && candidate !== before) {
        messageId = candidate;
        break;
      }
      await sleep(2000);
    }
    if (!messageId) {
      if (Date.now() > deadline)
        fail(2, `no login mail for ${ADMIN_EMAIL} (is Mailpit port-forwarded?)`);
      log('the resend damper is holding the code; waiting 61s');
      await sleep(61000);
    }
  }

  const message = await (await fetch(`${config.mailpit}/api/v1/message/${messageId}`)).text();
  const textPart = (message.match(/"Text":"([^"]*)"/) || [])[1] || '';
  const code = (textPart.match(/[0-9]{6}/) || [])[0];
  if (!code) fail(2, 'the Mailpit message carried no login code');

  const verified = await call('POST', '/v1/auth/otp/verify', { email: ADMIN_EMAIL, code });
  token = verified.json?.accessToken || findValue(verified.json, 'accessToken') || '';
  if (!token) fail(2, `otp verify answered ${verified.status} without an access token`);
  log(`signed in as ${ADMIN_EMAIL}`);
}

// ---------------------------------------------------------------------------
// Fixtures: two items, a recipe, a supplier, a price list and a customer
// ---------------------------------------------------------------------------

const fixtures = { rawId: '', productId: '', bomId: '', supplierId: '', customerId: '' };

async function prepare() {
  const rawSku = `CHAOS-${STAMP}-RAW`;
  const productSku = `CHAOS-${STAMP}-PRD`;

  const raw = await call('POST', '/v1/items', {
    sku: rawSku,
    type: 'RAW_MATERIAL',
    name: 'Chaos drill steel',
    unitCode: 'KG',
    imageKey: `items/${rawSku}.png`,
  });
  if (raw.status !== 201) fail(2, `creating the raw material answered ${raw.status}: ${raw.text}`);
  fixtures.rawId = findId(raw.json, 'itemId', 'id');
  if (!fixtures.rawId) fail(2, `the raw material came back without an id: ${raw.text}`);

  const product = await call('POST', '/v1/items', {
    sku: productSku,
    type: 'FINISHED_GOOD',
    name: 'Chaos drill tank',
    unitCode: 'PCS',
    imageKey: `items/${productSku}.png`,
    price: '500000',
    tankSpec: { capacityLiters: 1000, shape: 'VERTICAL_CYLINDER', color: 'blue' },
  });
  if (product.status !== 201)
    fail(2, `creating the product answered ${product.status}: ${product.text}`);
  fixtures.productId = findId(product.json, 'itemId', 'id');
  if (!fixtures.productId) fail(2, `the product came back without an id: ${product.text}`);

  const supplier = await call('POST', '/v1/suppliers', {
    code: `CS-${STAMP}`,
    name: 'Chaos drill supplier',
  });
  if (supplier.status !== 201)
    fail(2, `creating the supplier answered ${supplier.status}: ${supplier.text}`);
  fixtures.supplierId = findId(supplier.json, 'supplierId', 'id');
  if (!fixtures.supplierId) fail(2, `the supplier came back without an id: ${supplier.text}`);

  // 2 KG of steel per unit, so one production run of 5 units eats 10 KG.
  const bom = await call('POST', '/v1/boms', {
    itemId: fixtures.productId,
    lines: [{ materialItemId: fixtures.rawId, quantityPerUnit: '2' }],
  });
  if (bom.status !== 201) fail(2, `creating the recipe answered ${bom.status}: ${bom.text}`);
  fixtures.bomId = findId(bom.json, 'bomId', 'id');
  if (!fixtures.bomId) fail(2, `the recipe came back without an id: ${bom.text}`);
  const activated = await call('POST', `/v1/boms/${fixtures.bomId}/activate`, {});
  if (activated.status !== 200)
    fail(2, `activating the recipe answered ${activated.status}: ${activated.text}`);

  const list = await call('POST', '/v1/price-lists', {
    code: `CP-${STAMP}`,
    name: 'Chaos drill list',
    isDefault: true,
    items: [{ itemId: fixtures.productId, currency: 'SYP', minQty: '1', unitPrice: '250' }],
  });
  if (list.status !== 201) fail(2, `creating the price list answered ${list.status}: ${list.text}`);
  const priceListId = findId(list.json, 'priceListId', 'id');
  if (!priceListId) fail(2, `the price list came back without an id: ${list.text}`);

  const customer = await call('POST', '/v1/customers', {
    code: `CC-${STAMP}`,
    type: 'WHOLESALE',
    name: 'Chaos drill customer',
    priceListId,
    paymentTermsDays: 30,
  });
  if (customer.status !== 201)
    fail(2, `creating the customer answered ${customer.status}: ${customer.text}`);
  fixtures.customerId = findId(customer.json, 'customerId', 'id');
  if (!fixtures.customerId) fail(2, `the customer came back without an id: ${customer.text}`);

  // 2,000 KG of steel: enough that a sale never fails for want of stock, so a
  // rejection would be a defect rather than the domain refusing an order.
  await purchase(2000);
  log(
    `fixtures ready: raw ${fixtures.rawId}, product ${fixtures.productId}, customer ${fixtures.customerId}`,
  );
}

// ---------------------------------------------------------------------------
// The load
// ---------------------------------------------------------------------------

let purchaseSeq = 0;

async function purchase(quantity = 200) {
  purchaseSeq += 1;
  const draft = await call('POST', '/v1/purchase-invoices', {
    supplierId: fixtures.supplierId,
    supplierInvoiceNo: `CHAOS-${STAMP}-P${purchaseSeq}-${randomBetween(100, 999)}`,
    invoiceDate: DAY,
    currency: 'SYP',
    fxRate: '1',
    lines: [{ itemId: fixtures.rawId, quantity: String(quantity), unitPrice: '10' }],
  });
  if (draft.status !== 201)
    throw new Error(`purchase draft answered ${draft.status}: ${draft.text.slice(0, 160)}`);
  const invoiceId = findId(draft.json, 'invoiceId', 'id');
  if (!invoiceId)
    throw new Error(`purchase draft came back without an id: ${draft.text.slice(0, 160)}`);
  const confirmed = await call(
    'POST',
    `/v1/purchase-invoices/${invoiceId}/confirm`,
    {},
    `${RUN_TAG}-pinv-${invoiceId}`,
    2,
  );
  if (confirmed.status !== 200)
    throw new Error(
      `purchase confirm answered ${confirmed.status}: ${confirmed.text.slice(0, 160)}`,
    );
  stats.docs.purchases += 1;
  await poll(
    `purchase ${invoiceId}`,
    async () => (await call('GET', `/v1/purchase-invoices/${invoiceId}`)).json,
    (doc) => ['APPLIED', 'FAILED'].includes(findValue(doc, 'inventoryStatus')),
    config.applyTimeoutSeconds,
  ).catch((error) => stats.unsettled.push(error.message));
  return invoiceId;
}

async function production() {
  const planned = await call('POST', '/v1/production-runs', {
    businessDate: DAY,
    outputs: [{ bomId: fixtures.bomId, goodQty: '5' }],
  });
  if (planned.status !== 201)
    throw new Error(`production plan answered ${planned.status}: ${planned.text.slice(0, 160)}`);
  const runId = findId(planned.json, 'runId', 'id');
  if (!runId)
    throw new Error(`production plan came back without an id: ${planned.text.slice(0, 160)}`);
  const completed = await call(
    'POST',
    `/v1/production-runs/${runId}/complete`,
    {},
    `${RUN_TAG}-run-${runId}`,
    2,
  );
  if (completed.status !== 200)
    throw new Error(
      `production complete answered ${completed.status}: ${completed.text.slice(0, 160)}`,
    );
  stats.docs.production += 1;
  await poll(
    `production run ${runId}`,
    async () => (await call('GET', `/v1/production-runs/${runId}`)).json,
    (doc) => ['APPLIED', 'FAILED'].includes(findValue(doc, 'inventoryStatus')),
    config.applyTimeoutSeconds,
  ).catch((error) => stats.unsettled.push(error.message));
}

const invoices = [];

async function sale() {
  const order = await call('POST', '/v1/orders', {
    customerId: fixtures.customerId,
    currency: 'SYP',
    deliveryMethod: 'PICKUP',
    lines: [{ itemId: fixtures.productId, quantity: '1' }],
  });
  if (order.status !== 201)
    throw new Error(`order answered ${order.status}: ${order.text.slice(0, 160)}`);
  const orderId = findId(order.json, 'orderId', 'id');
  if (!orderId) throw new Error(`order came back without an id: ${order.text.slice(0, 160)}`);
  stats.docs.orders += 1;

  const confirmedOrder = await call(
    'POST',
    `/v1/orders/${orderId}/confirm`,
    {},
    `${RUN_TAG}-ord-${orderId}`,
    2,
  );
  if (confirmedOrder.status !== 200 && confirmedOrder.status !== 409) {
    throw new Error(
      `order confirm answered ${confirmedOrder.status}: ${confirmedOrder.text.slice(0, 160)}`,
    );
  }
  const reserved = await poll(
    `order ${orderId}`,
    async () => (await call('GET', `/v1/orders/${orderId}`)).json,
    (doc) => ['APPLIED', 'FAILED'].includes(findValue(doc, 'reservationStatus')),
    config.applyTimeoutSeconds,
  ).catch((error) => {
    stats.unsettled.push(error.message);
    return undefined;
  });
  if (!reserved || findValue(reserved, 'reservationStatus') !== 'APPLIED') return;

  const draft = await call('POST', '/v1/invoices', { orderId });
  if (draft.status !== 201)
    throw new Error(`invoice draft answered ${draft.status}: ${draft.text.slice(0, 160)}`);
  const invoiceId = findId(draft.json, 'invoiceId', 'id');
  if (!invoiceId)
    throw new Error(`invoice draft came back without an id: ${draft.text.slice(0, 160)}`);

  // The same key on every retry: if the first confirm reached the service and
  // only the answer was lost, the repeat must return that same result instead
  // of posting the invoice a second time.
  const key = `${RUN_TAG}-inv-${invoiceId}`;
  const confirmed = await call('POST', `/v1/invoices/${invoiceId}/confirm`, {}, key, 3);
  if (confirmed.status !== 200 && confirmed.status !== 409) {
    throw new Error(
      `invoice confirm answered ${confirmed.status}: ${confirmed.text.slice(0, 160)}`,
    );
  }
  stats.docs.invoices += 1;

  const settled = await poll(
    `invoice ${invoiceId}`,
    async () => (await call('GET', `/v1/invoices/${invoiceId}`)).json,
    (doc) => ['CONFIRMED', 'REJECTED', 'CANCELLED'].includes(findValue(doc, 'status')),
    config.applyTimeoutSeconds,
  ).catch((error) => {
    stats.unsettled.push(error.message);
    return undefined;
  });
  if (findValue(settled, 'status') === 'CONFIRMED') invoices.push(invoiceId);
}

let paymentSeq = 0;

async function payment() {
  if (invoices.length === 0) return;
  const invoiceId = pick(invoices);
  paymentSeq += 1;
  const paid = await call(
    'POST',
    '/v1/payments',
    {
      customerId: fixtures.customerId,
      tenderCurrency: 'SYP',
      tenderAmount: '50',
      settleCurrency: 'SYP',
      method: 'CASH',
      reference: invoiceId,
    },
    `${RUN_TAG}-pay-${paymentSeq}`,
    2,
  );
  if (paid.status !== 201 && paid.status !== 200)
    throw new Error(`payment answered ${paid.status}: ${paid.text.slice(0, 160)}`);
  stats.docs.payments += 1;
}

async function loadWorker(workerId, deadline) {
  while (Date.now() < deadline) {
    // Production runs first more often than not: a sale needs a finished tank,
    // and the drill's own production is what puts one on the shelf.
    const roll = Math.random();
    const operation =
      roll < 0.45 ? 'production' : roll < 0.85 ? 'sale' : roll < 0.95 ? 'payment' : 'purchase';
    try {
      if (operation === 'production') await production();
      else if (operation === 'sale') await sale();
      else if (operation === 'payment') await payment();
      else await purchase(200);
    } catch (error) {
      stats.failures.push({ operation, error: String(error.message).slice(0, 160) });
      await sleep(randomBetween(1000, 3000));
    }
    await sleep(randomBetween(150, 600));
  }
  log(`worker ${workerId} stopped`);
}

// ---------------------------------------------------------------------------
// The faults
// ---------------------------------------------------------------------------

async function kubectl(...args) {
  const { stdout } = await run('kubectl', ['-n', config.namespace, ...args], { timeout: 240000 });
  return stdout.trim();
}

const faults = [];

async function injectFault(kind) {
  const startedAt = Date.now();
  const record = { round: 0, kind, at: new Date().toISOString(), recoveredInMs: 0, error: '' };
  try {
    if (kind === 'rabbitmq') {
      const pods = await kubectl(
        'get',
        'pods',
        '-l',
        'app.kubernetes.io/name=rabbitmq',
        '-o',
        'jsonpath={.items[*].metadata.name}',
      );
      for (const pod of pods.split(/\s+/).filter(Boolean))
        await kubectl('delete', 'pod', pod, '--wait=false');
      await kubectl('rollout', 'status', 'statefulset/rabbitmq', '--timeout=180s');
    } else if (kind === 'postgres') {
      await kubectl('rollout', 'restart', 'statefulset/postgres');
      await kubectl('rollout', 'status', 'statefulset/postgres', '--timeout=240s');
    } else {
      const pods = await kubectl(
        'get',
        'pods',
        '-l',
        `app.kubernetes.io/name=${kind}`,
        '-o',
        'jsonpath={.items[*].metadata.name}',
      );
      const pod = pick(pods.split(/\s+/).filter(Boolean));
      if (!pod) throw new Error(`no ${kind} pod to delete`);
      await kubectl('delete', 'pod', pod, '--wait=false');
      await kubectl('rollout', 'status', `deployment/${kind}`, '--timeout=180s');
    }
  } catch (error) {
    record.error = String(error.message).split('\n')[0].slice(0, 200);
  }
  record.recoveredInMs = Date.now() - startedAt;
  faults.push(record);
  log(
    `fault ${kind} ${record.error ? `failed: ${record.error}` : `recovered in ${Math.round(record.recoveredInMs / 1000)}s`}`,
  );
}

async function chaosLoop(round, deadline) {
  // A shuffled deck per round, not an independent draw: the milestone names
  // four faults, and a random draw can pick the same one six times and leave
  // PostgreSQL alone all evening. Each round walks all four, then reshuffles if
  // the load lasts long enough.
  const deck = [];
  const refill = () => {
    const kinds = ['rabbitmq', 'inventory', 'sales', 'postgres'];
    while (kinds.length > 0)
      deck.push(kinds.splice(Math.floor(Math.random() * kinds.length), 1)[0]);
  };

  while (Date.now() < deadline) {
    await sleep(
      randomBetween(Math.max(3, config.faultEverySeconds - 4), config.faultEverySeconds + 4) * 1000,
    );
    if (Date.now() >= deadline) break;
    if (deck.length === 0) refill();
    const kind = deck.shift();
    await injectFault(kind);
    faults[faults.length - 1].round = round;
  }
}

// ---------------------------------------------------------------------------
// Invariants: SQL through the PostgreSQL pod
// ---------------------------------------------------------------------------

const DATABASES = [
  'bkdash_auth',
  'bkdash_sales',
  'bkdash_inventory',
  'bkdash_procurement',
  'bkdash_production',
  'bkdash_finance',
  'bkdash_hr',
  'bkdash_notification',
];

async function sql(database, query) {
  const { stdout } = await run(
    'kubectl',
    [
      '-n',
      config.namespace,
      'exec',
      'postgres-0',
      '--',
      'psql',
      '-U',
      'postgres',
      '-d',
      database,
      '-tAc',
      query,
    ],
    { timeout: 60000 },
  );
  return stdout.trim();
}

async function scalar(database, query) {
  const value = await sql(database, query);
  return Number(value.split('\n')[0]);
}

async function outboxBacklog() {
  let total = 0;
  for (const database of DATABASES) {
    const exists = await sql(database, `SELECT to_regclass('public.outbox_events') IS NOT NULL`);
    if (exists !== 't') continue;
    total += await scalar(
      database,
      `SELECT count(*) FROM outbox_events WHERE published_at IS NULL`,
    );
  }
  return total;
}

async function queueBacklog() {
  const lines = await kubectl(
    'exec',
    'rabbitmq-0',
    '--',
    'rabbitmqctl',
    'list_queues',
    'name',
    'messages_ready',
    'messages_unacknowledged',
  );
  let ready = 0;
  let unacked = 0;
  const busy = [];
  for (const line of lines.split('\n')) {
    const [name, readyCount, unackedCount] = line.trim().split(/\s+/);
    // rabbitmqctl prints a timeout banner and a header before the rows.
    if (!name || name === 'name' || !/^\d+$/.test(readyCount || '')) continue;
    const count = Number(readyCount) + Number(unackedCount || 0);
    ready += Number(readyCount);
    unacked += Number(unackedCount || 0);
    if (count > 0) busy.push(`${name}=${count}`);
  }
  return { ready, unacked, busy };
}

/**
 * The load's own unfinished work: an invoice whose confirm call never got an
 * answer stays DRAFT, and that is the client giving up, not the platform losing
 * a reply. The drill finishes what it started — a human would press confirm
 * again — and only then does the invariant mean "nothing is stuck". A
 * CONFIRMING invoice is deliberately NOT retried: that one is the saga's job.
 */
async function finishDrafts() {
  const drafts = await sql(
    'bkdash_sales',
    `SELECT id FROM invoices WHERE customer_id = '${fixtures.customerId}' AND status = 'DRAFT'`,
  );
  const ids = drafts
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (ids.length === 0) return;
  log(`finishing ${ids.length} draft invoice(s) the load left behind`);
  for (const id of ids) {
    const key = `${RUN_TAG}-inv-${id}`;
    try {
      await call('POST', `/v1/invoices/${id}/confirm`, {}, key, 3);
    } catch (error) {
      stats.failures.push({
        operation: 'finishDrafts',
        error: String(error.message).slice(0, 160),
      });
    }
  }
  await poll(
    'the drafted invoices',
    async () =>
      Number(
        await scalar(
          'bkdash_sales',
          `SELECT count(*) FROM invoices WHERE customer_id = '${fixtures.customerId}' AND status IN ('DRAFT', 'CONFIRMING')`,
        ),
      ),
    (pending) => pending === 0,
    config.applyTimeoutSeconds,
  ).catch((error) => stats.unsettled.push(error.message));
}

async function waitForQuiet() {
  const deadline = Date.now() + config.settleSeconds * 1000;
  let streak = 0;
  let last = '';
  while (Date.now() < deadline) {
    const [outbox, queues] = await Promise.all([
      outboxBacklog().catch(() => -1),
      queueBacklog().catch(() => ({ ready: -1, unacked: -1, busy: ['rabbitmq unreachable'] })),
    ]);
    last =
      `outbox=${outbox} ready=${queues.ready} unacked=${queues.unacked}` +
      (queues.busy.length ? ` busy=${queues.busy.slice(0, 4).join(',')}` : '');
    if (outbox === 0 && queues.ready === 0 && queues.unacked === 0) streak += 1;
    else streak = 0;
    if (streak >= 3) return { quiet: true, detail: last };
    await sleep(5000);
  }
  return { quiet: false, detail: last };
}

async function checkInvariants() {
  const customer = fixtures.customerId;
  const results = [];

  const stuck = await sql(
    'bkdash_sales',
    `SELECT coalesce(string_agg(invoice_no || ':' || status, ', '), '') FROM invoices
     WHERE customer_id = '${customer}' AND status IN ('DRAFT', 'CONFIRMING')`,
  );
  results.push({
    name: 'no invoice stuck in DRAFT/CONFIRMING',
    ok: stuck === '',
    detail: stuck || 'none',
  });

  const noCogs = await scalar(
    'bkdash_sales',
    `SELECT count(*) FROM invoices WHERE customer_id = '${customer}' AND status = 'CONFIRMED' AND cogs_base IS NULL`,
  );
  results.push({
    name: 'every confirmed invoice has its COGS',
    ok: noCogs === 0,
    detail: `${noCogs} without cogs`,
  });

  // The cross-database comparison is done in two reads instead of dblink: the
  // invoice ids and their line counts from sales, the movement counts from
  // inventory.
  const invoiceShapes = await sql(
    'bkdash_sales',
    `SELECT i.id || ' ' || (SELECT count(*) FROM invoice_lines l WHERE l.invoice_id = i.id)
     FROM invoices i WHERE i.customer_id = '${customer}' AND i.status = 'CONFIRMED'`,
  );
  const expected = new Map();
  for (const line of invoiceShapes.split('\n').filter(Boolean)) {
    const [id, lines] = line.trim().split(/\s+/);
    expected.set(id, Number(lines));
  }
  const movementCounts = new Map();
  if (expected.size > 0) {
    const ids = [...expected.keys()].map((id) => `'${id}'`).join(',');
    const rows = await sql(
      'bkdash_inventory',
      `SELECT source_id || ' ' || count(*) FROM stock_movements
       WHERE source_type = 'SALES_INVOICE' AND reversal_of_id IS NULL AND source_id IN (${ids})
       GROUP BY source_id`,
    );
    for (const row of rows.split('\n').filter(Boolean)) {
      const [id, count] = row.trim().split(/\s+/);
      movementCounts.set(id, Number(count));
    }
  }
  const wrongMovements = [...expected.entries()].filter(
    ([id, lines]) => (movementCounts.get(id) || 0) !== lines,
  );
  results.push({
    name: 'one SALE movement per invoice line (no lost or doubled movement)',
    ok: wrongMovements.length === 0,
    detail: wrongMovements.length
      ? `${wrongMovements.length} invoices differ, e.g. ${wrongMovements
          .slice(0, 3)
          .map(([id, lines]) => `${id}: expected ${lines}, found ${movementCounts.get(id) || 0}`)
          .join('; ')}`
      : `${expected.size} invoices match`,
  });

  const wrongLedger = await scalar(
    'bkdash_sales',
    `SELECT count(*) FROM invoices i
     WHERE i.customer_id = '${customer}' AND i.status = 'CONFIRMED'
       AND (SELECT count(*) FROM customer_ledger_entries e
            WHERE e.entry_type = 'INVOICE' AND e.source_id = i.id) <> 1`,
  );
  results.push({
    name: 'exactly one ledger entry per confirmed invoice',
    ok: wrongLedger === 0,
    detail: `${wrongLedger} invoices without exactly one entry`,
  });

  const balances = await sql(
    'bkdash_inventory',
    `SELECT b.item_id || '|' || b.on_hand::text || '|' || b.value_base::text || '|' ||
            coalesce((SELECT sum(m.quantity) FROM stock_movements m WHERE m.item_id = b.item_id), 0)::text || '|' ||
            coalesce((SELECT sum(m.value_base) FROM stock_movements m WHERE m.item_id = b.item_id), 0)::text
     FROM stock_balances b
     JOIN items i ON i.id = b.item_id
     WHERE i.sku LIKE 'CHAOS-${STAMP}-%'`,
  );
  const stockMismatches = [];
  for (const row of balances.split('\n').filter(Boolean)) {
    const [itemId, onHand, value, movedQty, movedValue] = row.trim().split('|');
    if (
      Number(onHand) !== Number(movedQty) ||
      Math.abs(Number(value) - Number(movedValue)) > 0.01
    ) {
      stockMismatches.push(
        `${itemId}: balance ${onHand}/${value} vs movements ${movedQty}/${movedValue}`,
      );
    }
  }
  results.push({
    name: 'stock balances equal the sum of stock movements',
    ok: stockMismatches.length === 0,
    detail: stockMismatches.length ? stockMismatches.join('; ') : 'quantity and value match',
  });

  const party = await sql(
    'bkdash_sales',
    `SELECT
       (SELECT coalesce(sum(amount), 0)::text FROM customer_ledger_entries WHERE customer_id = '${customer}'),
       (SELECT coalesce(sum(total), 0)::text FROM invoices WHERE customer_id = '${customer}' AND status = 'CONFIRMED'),
       (SELECT coalesce(sum(settle_amount), 0)::text FROM payments WHERE customer_id = '${customer}' AND status = 'CONFIRMED'),
       (SELECT coalesce(sum(total), 0)::text FROM sales_returns WHERE customer_id = '${customer}' AND status = 'CONFIRMED')`,
  );
  const [ledger, invoiced, paid, returned] = party.split('|').map(Number);
  const expectedBalance = invoiced - paid - returned;
  results.push({
    name: 'party balance equals invoices - payments - returns',
    ok: Math.abs(ledger - expectedBalance) <= 0.01,
    detail: `ledger ${ledger.toFixed(2)} vs ${invoiced.toFixed(2)} - ${paid.toFixed(2)} - ${returned.toFixed(2)} = ${expectedBalance.toFixed(2)}`,
  });

  // One published event per document, scoped to this drill by time: a doubled
  // confirm would leave two rows, a lost one none.
  const invoiceEvents = await scalar(
    'bkdash_sales',
    `SELECT count(*) FROM outbox_events
     WHERE type = 'sales.invoice.confirmed.v1' AND published_at IS NOT NULL AND occurred_at >= '${startedAt}'`,
  );
  const confirmedInvoices = await scalar(
    'bkdash_sales',
    `SELECT count(*) FROM invoices WHERE customer_id = '${customer}' AND status = 'CONFIRMED'`,
  );
  results.push({
    name: 'one confirmed event per confirmed invoice (no lost or doubled event)',
    ok: invoiceEvents === confirmedInvoices,
    detail: `${invoiceEvents} events for ${confirmedInvoices} invoices`,
  });

  const paymentEvents = await scalar(
    'bkdash_sales',
    `SELECT count(*) FROM outbox_events
     WHERE type = 'sales.payment.received.v1' AND published_at IS NOT NULL AND occurred_at >= '${startedAt}'`,
  );
  const payments = await scalar(
    'bkdash_sales',
    `SELECT count(*) FROM payments WHERE customer_id = '${customer}' AND status = 'CONFIRMED'`,
  );
  results.push({
    name: 'one payment event per confirmed payment',
    ok: paymentEvents === payments,
    detail: `${paymentEvents} events for ${payments} payments`,
  });

  const outbox = await outboxBacklog();
  results.push({
    name: 'no unpublished outbox event left behind',
    ok: outbox === 0,
    detail: `${outbox} unpublished`,
  });

  const queues = await queueBacklog();
  const deadLetters = queues.busy.filter((entry) => entry.includes('.dlq='));
  results.push({
    name: 'every queue drained and no message dead-lettered',
    ok: queues.busy.length === 0,
    detail: queues.busy.length
      ? `${queues.busy.join(', ')}${deadLetters.length ? ` (dead letters: ${deadLetters.join(', ')})` : ''}`
      : 'all queues empty',
  });

  return results;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function waitForGateway() {
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${config.gateway}/health/ready`, {
        signal: AbortSignal.timeout(5000),
      });
      if (response.ok) return;
    } catch {
      // Not up yet.
    }
    await sleep(2000);
  }
  fail(2, `the gateway at ${config.gateway} is not ready`);
}

function roundHeader(round) {
  console.log('');
  console.log(`================ round ${round} / ${config.rounds} ================`);
}

async function main() {
  log(
    `chaos drill ${RUN_TAG}: ${config.rounds} rounds, ${config.loadSeconds}s of load, ${config.workers} workers`,
  );
  await waitForGateway();
  await signIn();
  await prepare();

  for (let round = 1; round <= config.rounds; round += 1) {
    roundHeader(round);
    const deadline = Date.now() + config.loadSeconds * 1000;
    const workers = Array.from({ length: config.workers }, (_, index) =>
      loadWorker(index + 1, deadline),
    );
    const chaos = config.chaos ? chaosLoop(round, deadline) : Promise.resolve();
    if (!config.chaos) log('--no-chaos: the load runs without faults');
    await Promise.all([...workers, chaos]);

    log(
      `${stats.docs.orders} orders, ${stats.docs.invoices} invoices, ${stats.docs.production} runs, ` +
        `${stats.docs.payments} payments, ${stats.docs.purchases} purchases so far; ` +
        `${stats.requests.failed} failed requests`,
    );
  }

  await finishDrafts();

  log('waiting for the platform to drain (outbox empty, queues empty)');
  const quiet = await waitForQuiet();
  log(
    quiet.quiet
      ? `quiet: ${quiet.detail}`
      : `NOT QUIET after ${config.settleSeconds}s: ${quiet.detail}`,
  );

  log('checking the invariants');
  const results = await checkInvariants();
  for (const result of results) {
    console.log(`  ${result.ok ? 'ok  ' : 'FAIL'}  ${result.name} — ${result.detail}`);
  }

  const faultsByKind = faults.reduce((counts, fault) => {
    counts[fault.kind] = (counts[fault.kind] || 0) + 1;
    return counts;
  }, {});

  console.log('');
  console.log('================ summary ================');
  console.log(
    `documents       ${stats.docs.orders} orders · ${stats.docs.invoices} invoices · ` +
      `${stats.docs.production} production runs · ${stats.docs.payments} payments · ${stats.docs.purchases} purchases`,
  );
  console.log(
    `requests        ${stats.requests.ok} ok · ${stats.requests.failed} failed (a failure is the point of the drill)`,
  );
  console.log(
    `faults          ${faults.length} total ${JSON.stringify(faultsByKind)}` +
      (faults.some((fault) => fault.error)
        ? ` · ${faults.filter((fault) => fault.error).length} did not recover`
        : ''),
  );
  if (stats.unsettled.length) {
    console.log(
      `unsettled       ${stats.unsettled.length} document(s) did not settle during the load`,
    );
    for (const message of stats.unsettled.slice(0, 5)) console.log(`                ${message}`);
  }
  if (stats.failures.length) {
    console.log(`errors          ${stats.failures.length} (first ones):`);
    for (const failure of stats.failures.slice(0, 5))
      console.log(`                ${JSON.stringify(failure)}`);
  }

  const broken = results.filter((result) => !result.ok);
  if (broken.length > 0 || !quiet.quiet) {
    console.log('');
    console.log(`FAIL — ${broken.length} invariant(s) broken after ${config.rounds} round(s)`);
    process.exit(1);
  }
  console.log('');
  console.log(`PASS — every invariant held after ${config.rounds} round(s) of load and faults`);
}

await main().catch((error) => {
  fail(1, error.stack || String(error));
});
