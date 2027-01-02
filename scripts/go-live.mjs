#!/usr/bin/env node
/**
 * scripts/go-live.mjs — M7.5: the go-live import (flow 5 of 13-flows.md).
 *
 * Reads a folder of CSV files and puts the factory's opening state into the
 * platform, in the order flow 5 requires: the catalogue (categories, items,
 * price lists), the parties (suppliers, customers), the cashboxes and banks
 * with their opening balances, one OPENING stock document per item, and one
 * `OPENING_BALANCE` ledger entry per (party, currency). Never a fake invoice
 * (02-conventions.md).
 *
 * The import is safe to run twice: every row has a key, and a row whose key is
 * already in the platform is reported as `exists` instead of written again —
 * the catalogue by its sku/code, a party opening by `OPENING:<party>:<currency>`
 * (the service's own key), and a stock row by its document reason
 * (`go-live stock <businessDate> <sku>`). Re-importing the same folder adds
 * nothing.
 *
 * `--dry-run` validates everything and prints the plan without writing: the
 * columns, the enums, the money, the duplicates inside each file, the units and
 * currencies, and the references between the files (an item's category must be
 * in categories.csv or already in the platform). Exit code 1 means at least one
 * row would fail or already failed.
 *
 * Requirements: a Gateway reachable over HTTP and an ADMIN account to sign in
 * as. The code is read from Mailpit, like scripts/smoke-m4.sh, unless a token
 * is passed in.
 *
 *   node scripts/go-live.mjs --dir=scripts/go-live --dry-run
 *   node scripts/go-live.mjs --dir=scripts/go-live
 *
 * Ops: GATEWAY_URL, MAILPIT_URL, ADMIN_EMAIL, GO_LIVE_TOKEN.
 * Exit codes: 0 everything planned (and written) cleanly, 1 a row failed,
 * 2 setup failed (no gateway, no login code), 64 bad usage.
 */
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

// ---------------------------------------------------------------------------
// Configuration and arguments
// ---------------------------------------------------------------------------

const USAGE = `usage: node scripts/go-live.mjs --dir=<folder> [--dry-run]
       [--business-date=YYYY-MM-DD] [--currencies=SYP,USD]
       [--gateway=URL] [--mailpit=URL] [--token=JWT]`;

function parseArgs(argv) {
  const options = {
    dir: '',
    dryRun: false,
    businessDate: new Date().toISOString().slice(0, 10),
    currencies: (process.env.GO_LIVE_CURRENCIES || 'SYP,USD')
      .split(',')
      .map((code) => code.trim().toUpperCase())
      .filter(Boolean),
    // 127.0.0.1 rather than localhost: Node resolves localhost to ::1 first
    // and the kind port-forward listens on IPv4 only.
    gateway: process.env.GATEWAY_URL || 'http://127.0.0.1:8080',
    mailpit: process.env.MAILPIT_URL || 'http://127.0.0.1:8025',
    adminEmail: process.env.ADMIN_EMAIL || 'admin@bkdash.local',
    token: process.env.GO_LIVE_TOKEN || '',
  };
  const strings = {
    '--dir': 'dir',
    '--business-date': 'businessDate',
    '--currencies': 'currencies',
    '--gateway': 'gateway',
    '--mailpit': 'mailpit',
    '--admin-email': 'adminEmail',
    '--token': 'token',
  };
  for (const arg of argv) {
    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') return { help: true };
    const [flag, value] = arg.includes('=')
      ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)]
      : [arg, undefined];
    const field = strings[flag];
    if (!field || value === undefined) {
      fail(64, `unknown argument: ${arg}\n${USAGE}`);
    }
    options[field] =
      field === 'currencies'
        ? value
            .split(',')
            .map((code) => code.trim().toUpperCase())
            .filter(Boolean)
        : value;
  }
  if (!options.dir) fail(64, `no --dir\n${USAGE}`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(options.businessDate)) {
    fail(64, `--business-date must be YYYY-MM-DD, got ${options.businessDate}`);
  }
  options.gateway = options.gateway.replace(/\/+$/, '');
  options.mailpit = options.mailpit.replace(/\/+$/, '');
  return options;
}

let options;

function fail(code, message) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// The Gateway
// ---------------------------------------------------------------------------

let token = '';

async function request(method, route, body) {
  const headers = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  let response;
  try {
    response = await fetch(`${options.gateway}${route}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30000),
    });
  } catch (error) {
    fail(2, `${method} ${route} did not answer at ${options.gateway}: ${error.message}`);
  }
  const text = await response.text();
  let json;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  if (response.status === 401 || response.status === 403) {
    fail(2, `${method} ${route} answered ${response.status}: the token is not allowed to do this`);
  }
  if (response.status >= 500) {
    fail(2, `${method} ${route} answered ${response.status}: ${String(text).slice(0, 200)}`);
  }
  return { status: response.status, json, text };
}

/** The HTTP status a refusal maps to, so a row can report the server's reason. */
function reasonOf(response) {
  const body = response.json;
  const message =
    typeof body?.message === 'string'
      ? body.message
      : typeof body?.error === 'string'
        ? body.error
        : response.text;
  return `${response.status} ${String(message).replace(/\s+/g, ' ').slice(0, 120)}`;
}

// ---------------------------------------------------------------------------
// Login (the OTP lands in Mailpit, like scripts/smoke-m4.sh)
// ---------------------------------------------------------------------------

async function newestMessageId() {
  const response = await fetch(
    `${options.mailpit}/api/v1/search?query=to%3A${encodeURIComponent(options.adminEmail)}`,
    { signal: AbortSignal.timeout(10000) },
  );
  if (!response.ok) {
    fail(2, `Mailpit answered ${response.status} at ${options.mailpit}`);
  }
  const text = await response.text();
  const match = text.match(/"ID":"([^"]*)"/);
  return match ? match[1] : '';
}

async function signIn() {
  if (options.token) {
    token = options.token;
    return;
  }
  const before = await newestMessageId();
  const deadline = Date.now() + 180000;
  let messageId = '';
  while (!messageId) {
    const response = await request('POST', '/v1/auth/otp/request', {
      email: options.adminEmail,
    });
    if (![200, 202, 429].includes(response.status)) {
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
      if (Date.now() > deadline) {
        fail(2, `no login mail for ${options.adminEmail} (is Mailpit port-forwarded?)`);
      }
      process.stdout.write('  the resend damper is holding the code; waiting 61s\n');
      await sleep(61000);
    }
  }

  const message = await (await fetch(`${options.mailpit}/api/v1/message/${messageId}`)).text();
  const textPart = (message.match(/"Text":"([^"]*)"/) || [])[1] || '';
  const code = (textPart.match(/[0-9]{6}/) || [])[0];
  if (!code) fail(2, 'the Mailpit message carried no login code');

  const verified = await request('POST', '/v1/auth/otp/verify', {
    email: options.adminEmail,
    code,
  });
  token = verified.json?.accessToken || '';
  if (!token) {
    fail(2, `otp verify answered ${verified.status} without an access token`);
  }
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

/**
 * One CSV file as rows of cells. Quoted cells may hold commas, newlines and
 * doubled quotes; a UTF-8 BOM is dropped (Excel writes one); blank lines are
 * skipped and `#` comments too, so an operator can leave notes in the file.
 */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const source = text.replace(/^\uFEFF/, '');
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (quoted) {
      if (char === '"' && source[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        cell += char;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(cell.trim());
      cell = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && source[index + 1] === '\n') index += 1;
      row.push(cell.trim());
      if (row.some((value) => value !== '')) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += char;
    }
  }
  row.push(cell.trim());
  if (row.some((value) => value !== '')) rows.push(row);
  return rows.filter((line) => !(line.length === 1 && line[0].startsWith('#')));
}

const isBlank = (value) => value === undefined || value === '';

/**
 * Reads one file of the folder. `columns` is `[name, required]`; the header
 * must carry every required column and nothing unknown, so a typo is an error
 * and not a silently ignored column. Returns `null` when the file is absent.
 */
async function readTable(file, columns) {
  let text;
  try {
    text = await readFile(path.join(options.dir, file), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const lines = parseCsv(text);
  if (lines.length === 0) {
    return { rows: [], errors: [`${file}: the file is empty`] };
  }
  const header = lines[0].map((cell) => cell.toLowerCase());
  const known = new Map(columns.map(([name, required]) => [name, required]));
  const errors = [];
  for (const cell of header) {
    if (!known.has(cell)) errors.push(`${file}:1: unknown column "${cell}"`);
  }
  for (const [name, required] of known) {
    if (required && !header.includes(name)) {
      errors.push(`${file}:1: the required column "${name}" is missing`);
    }
  }
  const rows = lines.slice(1).map((cells, index) => {
    const values = {};
    for (const [position, cell] of cells.entries()) {
      const name = header[position];
      if (name !== undefined) values[name] = cell;
    }
    return { line: index + 2, values };
  });
  return { rows, errors };
}

// ---------------------------------------------------------------------------
// Field checks
// ---------------------------------------------------------------------------

const ITEM_TYPES = ['RAW_MATERIAL', 'CONSUMABLE', 'FINISHED_GOOD', 'TRADED_GOOD'];
const CUSTOMER_TYPES = ['WHOLESALE', 'RETAIL', 'WALK_IN'];
const ACCOUNT_TYPES = ['CASH', 'BANK'];

const DECIMAL = /^-?\d{1,15}(\.\d+)?$/;

function decimalOf(value, { signed = false, dp = 2, allowZero = false } = {}) {
  if (isBlank(value)) return { error: 'a number is required' };
  if (!DECIMAL.test(value)) return { error: `"${value}" is not a decimal` };
  if (!signed && value.startsWith('-')) return { error: `"${value}" cannot be negative` };
  const fraction = value.split('.')[1] || '';
  if (fraction.length > dp) return { error: `"${value}" has more than ${dp} decimals` };
  if (!allowZero && Number(value) === 0) return { error: 'cannot be zero' };
  return { value };
}

function dateOf(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return { error: `"${value}" is not YYYY-MM-DD` };
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    return { error: `"${value}" is not a calendar day` };
  }
  return { value };
}

const isTrue = (value) => ['true', 'yes', '1', 'y'].includes(String(value).toLowerCase());
const isFalse = (value) => ['', 'false', 'no', '0', 'n'].includes(String(value).toLowerCase());

function booleanOf(value) {
  if (isTrue(value)) return { value: true };
  if (isFalse(value)) return { value: false };
  return { error: `"${value}" is not true/false` };
}

// ---------------------------------------------------------------------------
// Platform state (read once, then answered from memory)
// ---------------------------------------------------------------------------

const state = {
  units: null,
  categories: null,
  accounts: null,
  openingDocs: null,
  items: new Map(),
  priceLists: new Map(),
  suppliers: new Map(),
  customers: new Map(),
};

/**
 * The keys this run itself introduces. A dry run writes nothing, so a stock
 * row over an item from the same folder has to be checked against the plan and
 * not only against the platform.
 */
const planned = {
  categories: new Set(),
  items: new Set(),
  priceLists: new Set(),
  suppliers: new Set(),
  customers: new Set(),
};

async function page(route, field, limit) {
  const rows = [];
  for (let offset = 0; ; offset += limit) {
    const response = await request(
      'GET',
      `${route}${route.includes('?') ? '&' : '?'}limit=${limit}&offset=${offset}`,
    );
    const list = response.json?.[field] ?? [];
    rows.push(...list);
    if (list.length < limit || rows.length >= (response.json?.total ?? 0)) break;
  }
  return rows;
}

async function units() {
  if (state.units === null) {
    const response = await request('GET', '/v1/units');
    state.units = new Set((response.json?.units ?? []).map((unit) => unit.code));
  }
  return state.units;
}

async function categories() {
  if (state.categories === null) {
    state.categories = new Map(
      (await page('/v1/categories', 'categories', 100)).map((row) => [row.name, row]),
    );
  }
  return state.categories;
}

async function accounts() {
  if (state.accounts === null) {
    state.accounts = new Map(
      (await page('/v1/accounts', 'accounts', 200)).map((row) => [row.code, row]),
    );
  }
  return state.accounts;
}

/** The reasons of the confirmed-or-draft OPENING documents already entered. */
async function openingDocs() {
  if (state.openingDocs === null) {
    state.openingDocs = new Set(
      (await page('/v1/stock-adjustments?type=OPENING', 'adjustments', 100))
        .map((row) => row.reason)
        .filter(Boolean),
    );
  }
  return state.openingDocs;
}

async function findOne(kind, route, field, key, match) {
  const cache = state[kind];
  if (cache.has(key)) return cache.get(key);
  const response = await request('GET', `${route}?search=${encodeURIComponent(key)}&limit=100`);
  const found = (response.json?.[field] ?? []).find((row) => match(row)) ?? null;
  if (found) cache.set(key, found);
  return found;
}

const findItem = (sku) => findOne('items', '/v1/items', 'items', sku, (row) => row.sku === sku);
const findPriceList = (code) =>
  findOne('priceLists', '/v1/price-lists', 'priceLists', code, (row) => row.code === code);
const findSupplier = (code) =>
  findOne('suppliers', '/v1/suppliers', 'suppliers', code, (row) => row.code === code);
const findCustomer = (code) =>
  findOne('customers', '/v1/customers', 'customers', code, (row) => row.code === code);

// ---------------------------------------------------------------------------
// The plan: one entry per CSV row
// ---------------------------------------------------------------------------

const plan = [];
const files = [];

function addError(target, where, message) {
  target.errors.push(`${where}: ${message}`);
}

/**
 * One row of the plan. `key` names the row so a second run recognises it,
 * `write` performs it (never called by --dry-run), and `exists` is the
 * platform's answer when the key is already there.
 */
function addRow(entry) {
  plan.push(entry);
}

// ---------------------------------------------------------------------------
// The importers, in the order flow 5 requires
// ---------------------------------------------------------------------------

async function planCategories() {
  const file = 'categories.csv';
  const table = await readTable(file, [
    ['name', true],
    ['nameen', false],
    ['sortorder', false],
  ]);
  if (table === null) return;
  const result = { file, rowCount: table.rows.length, errors: [...table.errors] };
  files.push(result);
  const known = await categories();
  const seen = new Map();
  for (const { line, values } of table.rows) {
    const where = `${file}:${line}`;
    const name = values.name;
    if (isBlank(name)) {
      addError(result, where, 'name is required');
      continue;
    }
    if (seen.has(name)) {
      addError(result, where, `name "${name}" is also on line ${seen.get(name)}`);
      continue;
    }
    seen.set(name, line);
    let sortOrder;
    if (!isBlank(values.sortorder)) {
      if (!/^-?\d{1,4}$/.test(values.sortorder)) {
        addError(result, where, `sortOrder "${values.sortorder}" is not an integer`);
        continue;
      }
      sortOrder = Number(values.sortorder);
    }
    const body = {
      name,
      ...(isBlank(values.nameen) ? {} : { nameEn: values.nameen }),
      ...(sortOrder === undefined ? {} : { sortOrder }),
    };
    const existing = known.has(name) ? true : planned.categories.has(name);
    planned.categories.add(name);
    addRow({
      file,
      line,
      key: `category:${name}`,
      label: name,
      reason: existing ? 'exists' : '',
      write: async () => {
        const response = await request('POST', '/v1/categories', body);
        if (response.status !== 201) {
          return { outcome: 'failed', message: reasonOf(response) };
        }
        if (response.json?.category) {
          state.categories.set(name, response.json.category);
        }
        return { outcome: 'created' };
      },
    });

    if (!existing && !known.has(name)) {
      // Items later in the same folder may name it: keep the name resolvable
      // even though the id only arrives with the write.
      state.categories.set(name, { name, categoryId: null });
    }
  }
}

async function planItems() {
  const file = 'items.csv';
  const table = await readTable(file, [
    ['sku', true],
    ['type', true],
    ['name', true],
    ['unit', true],
    ['nameen', false],
    ['category', false],
    ['groupcode', false],
    ['minstocklevel', false],
    ['imagekey', true],
  ]);
  if (table === null) return;
  const result = { file, rowCount: table.rows.length, errors: [...table.errors] };
  files.push(result);
  const [knownUnits, knownCategories] = await Promise.all([units(), categories()]);
  const seen = new Map();
  for (const { line, values } of table.rows) {
    const where = `${file}:${line}`;
    const sku = values.sku;
    if (isBlank(sku)) {
      addError(result, where, 'sku is required');
      continue;
    }
    if (seen.has(sku)) {
      addError(result, where, `sku "${sku}" is also on line ${seen.get(sku)}`);
      continue;
    }
    seen.set(sku, line);
    if (!/^[A-Za-z0-9._-]{1,40}$/.test(sku)) {
      addError(
        result,
        where,
        `sku "${sku}" may only carry letters, digits, dot, dash and underscore`,
      );
      continue;
    }
    const type = values.type;
    if (!ITEM_TYPES.includes(type)) {
      addError(result, where, `type "${type}" is not one of ${ITEM_TYPES.join(', ')}`);
      continue;
    }
    if (isBlank(values.name)) {
      addError(result, where, 'name is required');
      continue;
    }
    const unit = values.unit;
    if (!knownUnits.has(unit)) {
      addError(
        result,
        where,
        `unknown unit "${unit}" (known: ${[...knownUnits].sort().join(', ') || 'none'})`,
      );
      continue;
    }
    const categoryName = isBlank(values.category) ? '' : values.category;
    if (
      categoryName !== '' &&
      !knownCategories.has(categoryName) &&
      !planned.categories.has(categoryName)
    ) {
      addError(result, where, `unknown category "${categoryName}" (add it to categories.csv)`);
      continue;
    }
    const imageKey = values.imagekey;
    if (isBlank(imageKey)) {
      addError(result, where, 'imageKey is required (upload the image first)');
      continue;
    }
    if (imageKey.length > 200 || !/^items\//.test(imageKey)) {
      addError(
        result,
        where,
        `imageKey "${imageKey}" must start with "items/" and be at most 200 characters`,
      );
      continue;
    }
    let minStockLevel;
    if (!isBlank(values.minstocklevel)) {
      const checked = decimalOf(values.minstocklevel, { dp: 3, allowZero: true });
      if (checked.error) {
        addError(result, where, `minStockLevel ${checked.error}`);
        continue;
      }
      minStockLevel = checked.value;
    }
    const existing = (await findItem(sku)) ?? (planned.items.has(sku) ? { itemId: null } : null);
    planned.items.add(sku);
    addRow({
      file,
      line,
      key: `item:${sku}`,
      label: sku,
      reason: existing ? 'exists' : '',
      write: async () => {
        // The category may have been created moments ago by this run.
        const category = categoryName === '' ? undefined : (await categories()).get(categoryName);
        if (categoryName !== '' && (!category || category.categoryId === null)) {
          return { outcome: 'failed', message: `category "${categoryName}" was not created` };
        }
        const response = await request('POST', '/v1/items', {
          sku,
          type,
          name: values.name,
          unitCode: unit,
          ...(isBlank(values.nameen) ? {} : { nameEn: values.nameen }),
          ...(category?.categoryId ? { categoryId: category.categoryId } : {}),
          ...(isBlank(values.groupcode) ? {} : { groupCode: values.groupcode }),
          ...(minStockLevel === undefined ? {} : { minStockLevel }),
          imageKey,
          ...(type === 'FINISHED_GOOD' ? { price: '500000' } : {}),
        });
        if (response.status !== 201) {
          return { outcome: 'failed', message: reasonOf(response) };
        }
        if (response.json?.item) state.items.set(sku, response.json.item);
        return { outcome: 'created' };
      },
    });
  }
}

async function planPriceLists() {
  const file = 'price-lists.csv';
  const table = await readTable(file, [
    ['code', true],
    ['name', true],
    ['isdefault', false],
  ]);
  if (table === null) return;
  const result = { file, rowCount: table.rows.length, errors: [...table.errors] };
  files.push(result);
  const seen = new Map();
  for (const { line, values } of table.rows) {
    const where = `${file}:${line}`;
    const code = values.code;
    if (isBlank(code)) {
      addError(result, where, 'code is required');
      continue;
    }
    if (seen.has(code)) {
      addError(result, where, `code "${code}" is also on line ${seen.get(code)}`);
      continue;
    }
    seen.set(code, line);
    if (isBlank(values.name)) {
      addError(result, where, 'name is required');
      continue;
    }
    const isDefault = booleanOf(values.isdefault);
    if (isDefault.error) {
      addError(result, where, `isDefault ${isDefault.error}`);
      continue;
    }
    const body = {
      code,
      name: values.name,
      ...(isDefault.value === undefined ? {} : { isDefault: isDefault.value }),
    };
    const existing =
      (await findPriceList(code)) ?? (planned.priceLists.has(code) ? { priceListId: null } : null);
    planned.priceLists.add(code);
    addRow({
      file,
      line,
      key: `price-list:${code}`,
      label: code,
      reason: existing ? 'exists' : '',
      write: async () => {
        const response = await request('POST', '/v1/price-lists', body);
        if (response.status !== 201) {
          return { outcome: 'failed', message: reasonOf(response) };
        }
        if (response.json?.priceList) {
          state.priceLists.set(code, response.json.priceList);
        }
        return { outcome: 'created' };
      },
    });
  }
}

async function planSuppliers() {
  const file = 'suppliers.csv';
  const table = await readTable(file, [
    ['code', true],
    ['name', true],
    ['phone', false],
    ['address', false],
    ['defaultcurrency', false],
    ['paymenttermsdays', false],
  ]);
  if (table === null) return;
  const result = { file, rowCount: table.rows.length, errors: [...table.errors] };
  files.push(result);
  const seen = new Map();
  for (const { line, values } of table.rows) {
    const where = `${file}:${line}`;
    const code = values.code;
    if (isBlank(code)) {
      addError(result, where, 'code is required');
      continue;
    }
    if (seen.has(code)) {
      addError(result, where, `code "${code}" is also on line ${seen.get(code)}`);
      continue;
    }
    seen.set(code, line);
    if (isBlank(values.name)) {
      addError(result, where, 'name is required');
      continue;
    }
    if (!isBlank(values.defaultcurrency) && !options.currencies.includes(values.defaultcurrency)) {
      addError(result, where, `unknown currency "${values.defaultcurrency}"`);
      continue;
    }
    let terms;
    if (!isBlank(values.paymenttermsdays)) {
      if (!/^\d{1,3}$/.test(values.paymenttermsdays)) {
        addError(
          result,
          where,
          `paymentTermsDays "${values.paymenttermsdays}" is not a whole number`,
        );
        continue;
      }
      terms = Number(values.paymenttermsdays);
    }
    const body = {
      code,
      name: values.name,
      ...(isBlank(values.phone) ? {} : { phone: values.phone }),
      ...(isBlank(values.address) ? {} : { address: values.address }),
      ...(isBlank(values.defaultcurrency) ? {} : { defaultCurrency: values.defaultcurrency }),
      ...(terms === undefined ? {} : { paymentTermsDays: terms }),
    };
    const existing =
      (await findSupplier(code)) ?? (planned.suppliers.has(code) ? { supplierId: null } : null);
    planned.suppliers.add(code);
    addRow({
      file,
      line,
      key: `supplier:${code}`,
      label: code,
      reason: existing ? 'exists' : '',
      write: async () => {
        const response = await request('POST', '/v1/suppliers', body);
        if (response.status !== 201) {
          return { outcome: 'failed', message: reasonOf(response) };
        }
        if (response.json?.supplier) state.suppliers.set(code, response.json.supplier);
        return { outcome: 'created' };
      },
    });
  }
}

async function planCustomers() {
  const file = 'customers.csv';
  const table = await readTable(file, [
    ['code', true],
    ['type', true],
    ['name', true],
    ['phone', false],
    ['city', false],
    ['paymenttermsdays', false],
    ['creditlimitbase', false],
    ['pricelist', false],
  ]);
  if (table === null) return;
  const result = { file, rowCount: table.rows.length, errors: [...table.errors] };
  files.push(result);
  const seen = new Map();
  for (const { line, values } of table.rows) {
    const where = `${file}:${line}`;
    const code = values.code;
    if (isBlank(code)) {
      addError(result, where, 'code is required');
      continue;
    }
    if (seen.has(code)) {
      addError(result, where, `code "${code}" is also on line ${seen.get(code)}`);
      continue;
    }
    seen.set(code, line);
    if (!CUSTOMER_TYPES.includes(values.type)) {
      addError(result, where, `type "${values.type}" is not one of ${CUSTOMER_TYPES.join(', ')}`);
      continue;
    }
    if (isBlank(values.name)) {
      addError(result, where, 'name is required');
      continue;
    }
    const priceListCode = isBlank(values.pricelist) ? '' : values.pricelist;
    if (
      priceListCode !== '' &&
      !(await findPriceList(priceListCode)) &&
      !planned.priceLists.has(priceListCode)
    ) {
      addError(result, where, `unknown price list "${priceListCode}" (add it to price-lists.csv)`);
      continue;
    }
    let creditLimit;
    if (!isBlank(values.creditlimitbase)) {
      const checked = decimalOf(values.creditlimitbase, {
        dp: 2,
        allowZero: true,
      });
      if (checked.error) {
        addError(result, where, `creditLimitBase ${checked.error}`);
        continue;
      }
      creditLimit = checked.value;
    }
    let terms;
    if (!isBlank(values.paymenttermsdays)) {
      if (!/^\d{1,3}$/.test(values.paymenttermsdays)) {
        addError(
          result,
          where,
          `paymentTermsDays "${values.paymenttermsdays}" is not a whole number`,
        );
        continue;
      }
      terms = Number(values.paymenttermsdays);
    }
    const existing =
      (await findCustomer(code)) ?? (planned.customers.has(code) ? { customerId: null } : null);
    planned.customers.add(code);
    addRow({
      file,
      line,
      key: `customer:${code}`,
      label: code,
      reason: existing ? 'exists' : '',
      write: async () => {
        // The price list may have been created moments ago by this run.
        const priceList = priceListCode === '' ? undefined : await findPriceList(priceListCode);
        const response = await request('POST', '/v1/customers', {
          code,
          type: values.type,
          name: values.name,
          ...(isBlank(values.phone) ? {} : { phone: values.phone }),
          ...(isBlank(values.city) ? {} : { city: values.city }),
          ...(terms === undefined ? {} : { paymentTermsDays: terms }),
          ...(creditLimit === undefined ? {} : { creditLimitBase: creditLimit }),
          ...(priceList?.priceListId ? { priceListId: priceList.priceListId } : {}),
        });
        if (response.status !== 201) {
          return { outcome: 'failed', message: reasonOf(response) };
        }
        if (response.json?.customer) state.customers.set(code, response.json.customer);
        return { outcome: 'created' };
      },
    });
  }
}

async function planAccounts() {
  const file = 'accounts.csv';
  const table = await readTable(file, [
    ['code', true],
    ['name', true],
    ['type', true],
    ['currency', true],
    ['openingbalance', false],
    ['openingdate', false],
    ['isdefault', false],
  ]);
  if (table === null) return;
  const result = { file, rowCount: table.rows.length, errors: [...table.errors] };
  files.push(result);
  const known = await accounts();
  const seen = new Map();
  for (const { line, values } of table.rows) {
    const where = `${file}:${line}`;
    const code = values.code;
    if (isBlank(code)) {
      addError(result, where, 'code is required');
      continue;
    }
    if (seen.has(code)) {
      addError(result, where, `code "${code}" is also on line ${seen.get(code)}`);
      continue;
    }
    seen.set(code, line);
    if (isBlank(values.name)) {
      addError(result, where, 'name is required');
      continue;
    }
    if (!ACCOUNT_TYPES.includes(values.type)) {
      addError(result, where, `type "${values.type}" is not one of ${ACCOUNT_TYPES.join(', ')}`);
      continue;
    }
    if (!options.currencies.includes(values.currency)) {
      addError(result, where, `unknown currency "${values.currency}"`);
      continue;
    }
    let openingBalance;
    if (!isBlank(values.openingbalance)) {
      if (!DECIMAL.test(values.openingbalance)) {
        addError(result, where, `openingBalance "${values.openingbalance}" is not a decimal`);
        continue;
      }
      openingBalance = values.openingbalance;
    }
    const openingDate = isBlank(values.openingdate)
      ? { value: options.businessDate }
      : dateOf(values.openingdate);
    if (openingDate.error) {
      addError(result, where, `openingDate ${openingDate.error}`);
      continue;
    }
    const isDefault = booleanOf(values.isdefault);
    if (isDefault.error) {
      addError(result, where, `isDefault ${isDefault.error}`);
      continue;
    }
    const body = {
      code,
      name: values.name,
      type: values.type,
      currency: values.currency,
      openingDate: openingDate.value,
      ...(openingBalance === undefined ? {} : { openingBalance }),
      ...(isDefault.value === undefined ? {} : { isDefault: isDefault.value }),
    };
    addRow({
      file,
      line,
      key: `account:${code}`,
      label: code,
      reason: known.has(code) ? 'exists' : '',
      write: async () => {
        const response = await request('POST', '/v1/accounts', body);
        if (response.status === 201) return { outcome: 'created' };
        return { outcome: 'failed', message: reasonOf(response) };
      },
    });
  }
}

async function planStock() {
  const file = 'stock.csv';
  const table = await readTable(file, [
    ['sku', true],
    ['quantity', true],
    ['unitcostbase', true],
  ]);
  if (table === null) return;
  const result = { file, rowCount: table.rows.length, errors: [...table.errors] };
  files.push(result);
  const knownDocs = await openingDocs();
  const seen = new Map();
  for (const { line, values } of table.rows) {
    const where = `${file}:${line}`;
    const sku = values.sku;
    if (isBlank(sku)) {
      addError(result, where, 'sku is required');
      continue;
    }
    if (seen.has(sku)) {
      addError(result, where, `sku "${sku}" is also on line ${seen.get(sku)}`);
      continue;
    }
    seen.set(sku, line);
    const quantity = decimalOf(values.quantity, { dp: 3 });
    if (quantity.error) {
      addError(result, where, `quantity ${quantity.error}`);
      continue;
    }
    const unitCost = decimalOf(values.unitcostbase, { dp: 6 });
    if (unitCost.error) {
      addError(result, where, `unitCostBase ${unitCost.error}`);
      continue;
    }
    const item = (await findItem(sku)) ?? (planned.items.has(sku) ? { itemId: null } : null);
    if (!item) {
      addError(result, where, `unknown item "${sku}" (add it to items.csv)`);
      continue;
    }
    // The document's reason is the row's key: a second run finds it and does
    // not count the same shelf twice.
    const reason = `go-live stock ${options.businessDate} ${sku}`;
    addRow({
      file,
      line,
      key: `stock:${sku}`,
      label: sku,
      reason: knownDocs.has(reason) ? 'exists' : '',
      write: async () => {
        // The item may have been created moments ago by this run.
        const itemId = item.itemId ?? (await findItem(sku))?.itemId;
        if (!itemId) {
          return { outcome: 'failed', message: `item "${sku}" was not created` };
        }
        const created = await request('POST', '/v1/stock-adjustments', {
          type: 'OPENING',
          businessDate: options.businessDate,
          reason,
          lines: [{ itemId, countedQty: quantity.value, unitCostBase: unitCost.value }],
        });
        if (created.status !== 201) {
          return { outcome: 'failed', message: reasonOf(created) };
        }
        const adjustmentId = created.json?.adjustment?.adjustmentId;
        const confirmed = await request(
          'POST',
          `/v1/stock-adjustments/${adjustmentId}/confirm`,
          {},
        );
        if (confirmed.status === 200) return { outcome: 'created' };
        return {
          outcome: 'failed',
          message: `the draft ${adjustmentId} could not be confirmed: ${reasonOf(confirmed)}`,
        };
      },
    });
  }
}

/**
 * The two party ledgers, in flow 5's last step: one signed `OPENING_BALANCE`
 * per (party, currency). The service already keys it on that pair, so a second
 * date configured does not matter: the answer is 409 already_opened and the
 * row is `exists`.
 */
async function planPartyBalances({ file, party, route, find, isPlanned }) {
  const table = await readTable(file, [
    [party, true],
    ['currency', true],
    ['amount', true],
    ['fxrate', false],
    ['note', false],
  ]);
  if (table === null) return;
  const result = { file, rowCount: table.rows.length, errors: [...table.errors] };
  files.push(result);
  const seen = new Map();
  for (const { line, values } of table.rows) {
    const where = `${file}:${line}`;
    const code = values[party];
    if (isBlank(code)) {
      addError(result, where, `${party} is required`);
      continue;
    }
    const currency = values.currency;
    if (!options.currencies.includes(currency)) {
      addError(result, where, `unknown currency "${currency}"`);
      continue;
    }
    const key = `${code}:${currency}`;
    if (seen.has(key)) {
      addError(result, where, `${key} is also on line ${seen.get(key)}`);
      continue;
    }
    seen.set(key, line);
    const amount = decimalOf(values.amount, { signed: true, dp: 2 });
    if (amount.error) {
      addError(result, where, `amount ${amount.error}`);
      continue;
    }
    let fxRate;
    if (!isBlank(values.fxrate)) {
      const checked = decimalOf(values.fxrate, { dp: 6 });
      if (checked.error) {
        addError(result, where, `fxRate ${checked.error}`);
        continue;
      }
      fxRate = checked.value;
    }
    const resolved = await find(code);
    if (!resolved && !isPlanned(code)) {
      addError(result, where, `unknown ${party} "${code}" (add it to ${party}s.csv)`);
      continue;
    }
    addRow({
      file,
      line,
      key: `${party}-opening:${key}`,
      label: key,
      reason: '',
      write: async () => {
        // The party may have been created moments ago by this run.
        const row = resolved ?? (await find(code));
        if (!row) {
          return { outcome: 'failed', message: `${party} "${code}" was not created` };
        }
        const response = await request('POST', `${route}/${row[`${party}Id`]}/opening-balance`, {
          currency,
          amount: amount.value,
          businessDate: options.businessDate,
          ...(fxRate === undefined ? {} : { fxRate }),
          ...(isBlank(values.note) ? {} : { note: values.note }),
        });
        if (response.status === 201) return { outcome: 'created' };
        if (response.status === 409) return { outcome: 'exists' };
        return { outcome: 'failed', message: reasonOf(response) };
      },
    });
  }
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

function printPlan(rows) {
  process.stdout.write('\n');
  for (const result of files) {
    const mine = rows.filter((row) => row.file === result.file);
    const created = mine.filter((row) => row.reason !== 'exists').length;
    const exists = mine.length - created;
    process.stdout.write(
      `  ${result.file.padEnd(22)} ${String(result.rowCount).padStart(3)} rows` +
        `   create ${String(created).padStart(3)}   exists ${String(exists).padStart(3)}\n`,
    );
  }
  const errors = files.flatMap((result) => result.errors);
  if (errors.length > 0) {
    process.stdout.write(`\n  errors (${errors.length}):\n`);
    for (const error of errors) process.stdout.write(`    ${error}\n`);
  }
  return errors;
}

/**
 * What the ledgers say after the import: the customer and supplier statements
 * of each imported currency. A drift is reported, not hidden — the checklist in
 * docs/runbooks/go-live.md wants the totals to match the paper books.
 */
async function reconcile(rows) {
  const lines = [];
  for (const row of rows) {
    if (!row.key.startsWith('customer-opening:') && !row.key.startsWith('supplier-opening:')) {
      continue;
    }
    if (row.outcome === 'failed') continue;
    const [, code, currency] = row.key.split(':');
    const isCustomer = row.key.startsWith('customer-opening:');
    const party = isCustomer ? await findCustomer(code) : await findSupplier(code);
    if (!party) continue;
    const id = isCustomer ? party.customerId : party.supplierId;
    const route = isCustomer ? '/v1/customers' : '/v1/suppliers';
    const response = await request('GET', `${route}/${id}/statement?currency=${currency}`);
    const balance = response.json?.closingBalance;
    if (balance === undefined) continue;
    lines.push(`  ${code} ${currency} closing ${balance}`);
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }

  const present = (await readdir(options.dir)).filter((name) => name.endsWith('.csv')).sort();
  if (present.length === 0) {
    fail(64, `${options.dir} holds no CSV files`);
  }

  await signIn();

  process.stdout.write(
    `go-live import — ${options.dryRun ? 'dry run' : 'writing'} (business date ${options.businessDate})\n` +
      `  gateway ${options.gateway} · currencies ${options.currencies.join(', ')}\n` +
      `  files   ${present.join(', ')}\n`,
  );

  // Planning reads the platform, so the whole folder is validated together:
  // an item's category may be in categories.csv, a stock row's sku in items.csv.
  await planCategories();
  await planItems();
  await planPriceLists();
  await planSuppliers();
  await planCustomers();
  await planAccounts();
  await planStock();
  await planPartyBalances({
    file: 'customer-balances.csv',
    party: 'customer',
    route: '/v1/customers',
    find: findCustomer,
    isPlanned: (code) => planned.customers.has(code),
  });
  await planPartyBalances({
    file: 'supplier-balances.csv',
    party: 'supplier',
    route: '/v1/suppliers',
    find: findSupplier,
    isPlanned: (code) => planned.suppliers.has(code),
  });

  const errors = printPlan(plan);
  if (options.dryRun) {
    process.stdout.write(
      errors.length === 0
        ? '\nDRY RUN — every row is valid; nothing was written.\n'
        : `\nDRY RUN — ${errors.length} row(s) would fail; nothing was written.\n`,
    );
    process.exit(errors.length === 0 ? 0 : 1);
  }
  if (errors.length > 0) {
    process.stdout.write(
      `\nSTOPPED — ${errors.length} row(s) are invalid; nothing was written.\n` +
        'Fix the files and run again (or pass --dry-run to see only the plan).\n',
    );
    process.exit(1);
  }

  const failed = [];
  for (const row of plan) {
    if (row.reason === 'exists') {
      row.outcome = 'exists';
      continue;
    }
    const result = await row.write();
    row.outcome = result.outcome;
    if (result.outcome === 'failed') {
      failed.push({ row, message: result.message });
      process.stdout.write(`  ✗ ${row.file}:${row.line} ${row.label} — ${result.message}\n`);
    } else if (result.outcome === 'created') {
      process.stdout.write(`  ✓ ${row.file}:${row.line} ${row.label}\n`);
    } else {
      process.stdout.write(`  = ${row.file}:${row.line} ${row.label} already there\n`);
    }
  }

  const created = plan.filter((row) => row.outcome === 'created').length;
  const exists = plan.filter((row) => row.outcome === 'exists').length;
  const reconciliations = failed.length === 0 ? await reconcile(plan) : [];
  if (reconciliations.length > 0) {
    process.stdout.write('\n  after the import:\n');
    for (const line of reconciliations) process.stdout.write(`${line}\n`);
  }

  process.stdout.write(
    `\nDONE — ${created} row(s) written, ${exists} already there, ${failed.length} failed.\n`,
  );
  process.exit(failed.length === 0 ? 0 : 1);
}

await main();
