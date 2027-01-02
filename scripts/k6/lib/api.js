/**
 * Shared helpers for the M7.4 load scenarios (docs/tasks/m7.md).
 *
 * k6 runs this in its own engine (goja): no Node APIs, no fetch, no timers —
 * only `k6/http` and `k6`'s `sleep`. The API surface is the Gateway's, the
 * same one `scripts/chaos.mjs` drives with Node.
 */

import http from 'k6/http';
import { sleep } from 'k6';

/** The Gateway on kind (kind publishes the control plane's port 80 on 8080). */
export const BASE_URL = (__ENV.BASE_URL || 'http://127.0.0.1:8080').replace(/\/+$/, '');

/** Mailpit's HTTP API: where the login code lands, as in the smoke walks. */
export const MAILPIT_URL = (__ENV.MAILPIT_URL || 'http://127.0.0.1:8025').replace(/\/+$/, '');

/**
 * Suffix of every document a run creates. The runner passes it in, and reads
 * the databases back by it afterwards.
 */
export const RUN_TAG = __ENV.RUN_TAG || `load-${Date.now()}`;

export const ADMIN_EMAIL = __ENV.ADMIN_EMAIL || 'admin@bkdash.local';

/** `YYYY-MM-DD` in UTC: `businessDate` on the opening stock. */
export const TODAY = new Date().toISOString().slice(0, 10);

export function headers(token, idempotencyKey) {
  const result = { accept: 'application/json', 'content-type': 'application/json' };
  if (token) result.authorization = `Bearer ${token}`;
  if (idempotencyKey) result['idempotency-key'] = idempotencyKey;
  return result;
}

/**
 * One call to the Gateway. `tags.name` groups the metric by route instead of
 * by the concrete URL, so a race over six invoices is one series in the report.
 */
export function request(method, path, body, token, idempotencyKey) {
  const params = { headers: headers(token, idempotencyKey), tags: { name: path } };
  const url = `${BASE_URL}${path}`;
  if (method === 'GET') return http.get(url, params);
  return http.request(method, url, body === undefined ? null : JSON.stringify(body), params);
}

export const post = (path, body, token, idempotencyKey) =>
  request('POST', path, body, token, idempotencyKey);

export const get = (path, token) => request('GET', path, undefined, token);

/** The parsed body, or undefined when the answer carried none. */
export function jsonOf(response) {
  try {
    return response.json();
  } catch {
    return undefined;
  }
}

/**
 * The id out of a create response. The controllers differ: some answer the
 * document itself, some wrap it (`{ invoice: … }`), so the walk looks for the
 * first UUID under any of the names a route uses for its id.
 */
export function uuidOf(value, ...names) {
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

/** The first string or number under `key` anywhere in a document snapshot. */
export function valueOf(value, key) {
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

/** The invoice's own status, not a line's. */
export function invoiceStatus(document) {
  return document?.invoice?.status ?? valueOf(document, 'status');
}

export function mustOk(response, what) {
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`${what} answered ${response.status}: ${String(response.body).slice(0, 160)}`);
  }
  return response;
}

// ---------------------------------------------------------------------------
// Login: the OTP is read from Mailpit, like scripts/chaos.mjs
// ---------------------------------------------------------------------------

function newestMessageId(email) {
  const response = http.get(
    `${MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:${email}`)}`,
    { tags: { name: 'mailpit/search' } },
  );
  if (response.status !== 200) return '';
  const messages = jsonOf(response)?.messages ?? [];
  return messages.length > 0 ? String(messages[0].ID) : '';
}

function codeOf(messageId) {
  const response = http.get(`${MAILPIT_URL}/api/v1/message/${messageId}`, {
    tags: { name: 'mailpit/message' },
  });
  if (response.status !== 200) return '';
  const text = String(jsonOf(response)?.Text ?? '');
  const match = text.match(/[0-9]{6}/);
  return match ? match[0] : '';
}

/**
 * Signs in as the seeded admin and returns the access token. The resend damper
 * (60 s) may hold the code back while the Mailpit list still shows the previous
 * one, so a miss waits the damper out instead of burning the OTP budget.
 */
export function signIn(email = ADMIN_EMAIL) {
  const before = newestMessageId(email);
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const asked = post('/v1/auth/otp/request', { email });
    if (asked.status !== 202 && asked.status !== 200 && asked.status !== 429) {
      throw new Error(
        `the OTP request answered ${asked.status}: ${String(asked.body).slice(0, 160)}`,
      );
    }
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      const messageId = newestMessageId(email);
      if (messageId && messageId !== before) {
        const code = codeOf(messageId);
        if (!code) throw new Error('the login mail carried no six-digit code');
        const verified = post('/v1/auth/otp/verify', { email, code });
        const token = valueOf(jsonOf(verified), 'accessToken');
        if (!token) {
          throw new Error(`otp/verify answered ${verified.status} without an access token`);
        }
        return String(token);
      }
      sleep(2);
    }
    // The damper: the next request is due sixty seconds after the last one.
    sleep(61);
  }
  throw new Error(`no login mail for ${email} (is Mailpit reachable at ${MAILPIT_URL}?)`);
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/**
 * The world a race sells from: one finished good with `stock` units on the
 * shelf, one price list and one customer. The opening stock is a single
 * adjustment document — the race is about confirmations, not about producing
 * the units first.
 */
export function prepareSale(token, options = {}) {
  const stock = String(options.stock ?? 3);
  const unitPrice = options.unitPrice ?? '200';
  const unitCost = options.unitCost ?? '100';
  // Two scenarios run in one pass with the same RUN_TAG (run.sh runs them back
  // to back), so the documents each one creates carry its own codes: a shared
  // customer code is a 409, a shared price list is a duplicate, and the runner
  // reads the rows back by these same strings afterwards.
  const sku = options.sku ?? `LOAD-${RUN_TAG}-PRD`;
  const priceListCode = options.priceListCode ?? `LP-${RUN_TAG}`;
  const customerCode = options.customerCode ?? `LC-${RUN_TAG}`;

  const item = post(
    '/v1/items',
    {
      sku,
      type: 'FINISHED_GOOD',
      name: 'Load test tank',
      unitCode: 'PCS',
      imageKey: `items/${sku}.png`,
      price: '500000',
      tankSpec: { capacityLiters: 1000, shape: 'VERTICAL_CYLINDER', color: 'blue' },
    },
    token,
  );
  mustOk(item, 'the product');
  const itemId = uuidOf(jsonOf(item), 'itemId', 'id');
  if (!itemId) throw new Error('the product came back without an id');

  const adjustment = post(
    '/v1/stock-adjustments',
    {
      type: 'OPENING',
      businessDate: TODAY,
      reason: `load test ${RUN_TAG}`,
      lines: [{ itemId, countedQty: stock, unitCostBase: unitCost }],
    },
    token,
  );
  mustOk(adjustment, 'the opening stock');
  const adjustmentId = uuidOf(jsonOf(adjustment), 'adjustmentId', 'id');
  if (!adjustmentId) throw new Error('the opening stock came back without an id');
  mustOk(
    post(`/v1/stock-adjustments/${adjustmentId}/confirm`, {}, token),
    'confirming the opening stock',
  );

  const list = post(
    '/v1/price-lists',
    {
      code: priceListCode,
      name: 'Load test list',
      isDefault: true,
      items: [{ itemId, currency: 'SYP', minQty: '1', unitPrice }],
    },
    token,
  );
  mustOk(list, 'the price list');
  const priceListId = uuidOf(jsonOf(list), 'priceListId', 'id');
  if (!priceListId) throw new Error('the price list came back without an id');

  const customer = post(
    '/v1/customers',
    {
      code: customerCode,
      type: 'WHOLESALE',
      name: 'Load test customer',
      priceListId,
      paymentTermsDays: 30,
    },
    token,
  );
  mustOk(customer, 'the customer');
  const customerId = uuidOf(jsonOf(customer), 'customerId', 'id');
  if (!customerId) throw new Error('the customer came back without an id');

  return { itemId, customerId, priceListId };
}

/** One direct DRAFT invoice: no order, so nothing is reserved before the race. */
export function draftInvoice(token, customerId, itemId, quantity) {
  const created = post(
    '/v1/invoices',
    {
      customerId,
      currency: 'SYP',
      deliveryMethod: 'PICKUP',
      lines: [{ itemId, quantity: String(quantity) }],
    },
    token,
  );
  mustOk(created, 'the invoice draft');
  const invoiceId = uuidOf(jsonOf(created), 'invoiceId', 'id');
  if (!invoiceId) throw new Error('the invoice draft came back without an id');
  return invoiceId;
}

/** Polls one invoice until the saga settles it, or the timeout expires. */
export function waitInvoice(invoiceId, token, timeoutSeconds = 60000, intervalSeconds = 2) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  let last;
  while (Date.now() < deadline) {
    const response = get(`/v1/invoices/${invoiceId}`, token);
    if (response.status === 200) {
      last = jsonOf(response);
      const status = invoiceStatus(last);
      if (status === 'CONFIRMED' || status === 'REJECTED' || status === 'CANCELLED') return last;
    }
    sleep(intervalSeconds);
  }
  return last;
}

/** Reads one invoice until its payment status reaches `expected`. */
export function waitPaymentStatus(invoiceId, token, expected, timeoutSeconds = 30000) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  let last;
  while (Date.now() < deadline) {
    const response = get(`/v1/invoices/${invoiceId}`, token);
    if (response.status === 200) {
      last = jsonOf(response);
      if (valueOf(last, 'paymentStatus') === expected) return last;
    }
    sleep(1);
  }
  return last;
}
