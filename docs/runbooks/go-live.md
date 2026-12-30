# Go-live: the opening balances

**Scope:** the one-time import a new factory runs before its first real
movement (M7.5, flow 5 of `docs/design/13-flows.md`). It opens the catalogue,
the parties, the cashboxes and the opening stock and balances — never a fake
invoice.

**Tool:** `scripts/go-live.mjs`. It reads a folder of CSV files, checks them as
strictly as the API does, and writes through the Gateway, so every row gets the
same validation, permissions, audit trail and events as an operator's click.
Nothing writes to a database directly.

## Before you start

1. A healthy platform: `npm run k8s:up`, then the Gateway on
   `http://127.0.0.1:8080` and Mailpit port-forwarded on `:8025` if the login
   code has to be read (`scripts/k8s-up.sh` does both).
2. The data as the paper books have it, one CSV per list. Start from
   `scripts/go-live-samples/` — nine files that import cleanly — and replace the
   rows. Column names are fixed; a missing required column or an unknown one is
   an error, not a silence.
3. **Agree the go-live business date first** (`--business-date`, default today
   UTC). Accounts, the OPENING stock documents and every `OPENING_BALANCE` entry
   carry it, so they never show up as sales or purchases in a later period.

| File | Columns | Notes |
| --- | --- | --- |
| `categories.csv` | name, nameEn, sortOrder | items name a category by its `name` |
| `items.csv` | sku, type, name, unit, nameEn, category, groupCode, minStockLevel, imageKey | `type` is RAW_MATERIAL, CONSUMABLE, FINISHED_GOOD or TRADED_GOOD; a FINISHED_GOOD needs its tank spec, so import those through the API; `imageKey` is required on every row — upload the image with `POST /v1/items/images` first and put the returned `items/...` key here |
| `price-lists.csv` | code, name, isDefault | prices are added later, per item |
| `suppliers.csv` | code, name, phone, address, defaultCurrency, paymentTermsDays | |
| `customers.csv` | code, type, name, phone, city, paymentTermsDays, creditLimitBase, pricelist | `type` is WHOLESALE, RETAIL or WALK_IN |
| `accounts.csv` | code, name, type, currency, openingBalance, openingDate, isDefault | `type` is CASH or BANK; `openingBalance` and `openingDate` are the go-live count |
| `stock.csv` | sku, quantity, unitCostBase | becomes one OPENING document per item |
| `customer-balances.csv` | customer, currency, amount, fxRate, note | signed: positive = the customer owes us |
| `supplier-balances.csv` | supplier, currency, amount, fxRate, note | signed: positive = we owe the supplier |

Every item row must carry an `imageKey` with the `items/` prefix; the import
refuses a row without one. Upload the image first with `POST /v1/items/images`
and copy the returned `imageKey` into the CSV.

Amounts are plain decimals with at most two fraction digits, quantities at most
three, unit costs at most six. `fxRate` is BASE per unit of the row's currency
and is pinned to 1 for the base currency.

## The run

```bash
# 1. See the plan: nothing is written.
node scripts/go-live.mjs --dir=go-live-data --dry-run --business-date=2026-01-01

# 2. Write it.
node scripts/go-live.mjs --dir=go-live-data --business-date=2026-01-01

# 3. Run it again: every row answers `already there`, nothing is added.
node scripts/go-live.mjs --dir=go-live-data --business-date=2026-01-01
```

The order is the order of flow 5, by itself: categories → items → price lists →
suppliers → customers → accounts → stock → customer balances → supplier
balances. The whole folder is validated before the first write, so a typo on
line 40 of `items.csv` stops the run before `accounts.csv` is touched.

Exit codes: **0** everything planned (and written) cleanly, **1** at least one
row failed (the row and the server's reason are printed), **2** setup failed —
no Gateway, no login code — **64** bad usage.

Overrides: `--gateway`, `--mailpit`, `--admin-email`, `--token` (skip the OTP
login when you already hold a token), `--currencies` (default `SYP,USD`).
Environment: `GATEWAY_URL`, `MAILPIT_URL`, `ADMIN_EMAIL`, `GO_LIVE_TOKEN`.

### Why a second run is safe

Every row has a key, and the plan looks it up before writing:

- catalogue rows by their natural key — `sku`, `code`, or a category's `name`;
- a party opening by `(party, currency)`, which is the ledger entry's own
  idempotency key in the service, so a repeat answers 409 `already_opened`;
- a stock row by its document reason, `go-live stock <businessDate> <sku>`: the
  OPENING document is found and the shelf is not counted twice.

A row that exists is **not** updated. Re-importing a corrected file therefore
only adds what is missing; to change an amount already entered, use the
platform (a reversing entry for a ledger, the account's update route for a
cashbox) so the correction is visible in the audit trail.

## Reconciliation checklist

Run these after the import, before any real document is issued. Each one must
match the paper books; a mismatch is fixed at the source and re-imported, never
edited in the database.

1. **Catalogue**: `GET /v1/items?limit=100` counts what `items.csv` holds, and
   every row has its category and unit.
2. **Stock**: `GET /v1/stock/balances` — `onHand` per item equals the
   `quantity` column, and `avgCostBase` equals `unitCostBase` (the OPENING line
   sets the weighted average). The import prints each stock document it
   confirmed, so the OPENING documents and the ledger can be read back with
   `GET /v1/stock/ledger?type=OPENING`.
3. **Cashboxes and banks**: `GET /v1/accounts` — `openingBalance` equals the
   file and `balance` equals `openingBalance` (no entries yet). One default per
   currency.
4. **Receivables**: per customer, `GET /v1/customers/{id}/statement?currency=…`
   — `closingBalance` equals the `amount` in `customer-balances.csv`. The import
   prints those closing balances itself when every row succeeded.
5. **Payables**: the same through
   `GET /v1/suppliers/{id}/statement?currency=…`; the closing balance is the
   file's `amount`.
6. **Total check**: the sum of the customer closing balances equals the
   receivables total on the paper books, and the sum of the supplier closing
   balances equals the payables total. Write both totals and their source in the
   go-live record.
7. **No documents**: `GET /v1/sales/invoices` and
   `GET /v1/procurement/purchase-invoices` are empty, apart from whatever the
   factory legitimately issued after go-live.

## When it breaks

- **`unknown unit`** — the unit is not seeded. The seeded units are
  `KG, TON, L, PCS` (`deploy/k8s/base/migrations/inventory-job.yaml`); an item's
  unit is immutable once created, so fix the CSV, not the item.
- **`unknown item` / `unknown customer` in `stock.csv` or a balance file** —
  the row's `sku`/`code` is missing, or its create failed earlier in the run.
- **`imageKey is required`** — the row is missing its image key. Upload the
  image through `POST /v1/items/images` and put the returned `items/...` key in
  `items.csv`.
- **`409 already_opened` on a balance you expected to write** — the party
  already has an opening in that currency. Correct it with a reversing entry.
- **`invalid_fx_rate`** — a non-base currency with no `fxRate`, or a base
  currency whose `fxRate` is not 1.
- **`entries_exist`** — the ledger already moved and an opening would be a
  correction. Do not force it by hand: use a reversing/adjustment entry.
- **The login never arrives** — Mailpit is not port-forwarded, or the resend
  damper is holding the code; the script says so and waits 61 seconds.
