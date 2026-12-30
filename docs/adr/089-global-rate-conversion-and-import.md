# ADR-089 — One global rate converts price-list tiers, and finance imports the parallel-market rate

- Status: accepted
- Date: 2026-12-29
- Supersedes: nothing. Extends ADR-087 (the server prices customer
  orders) and ADR-063 (exchange rates are history).

## Context

The customer catalog showed only the items that happened to have a price-list
tier in the selected currency, so switching between SYP and USD changed the
item set rather than only the displayed prices. An item priced in one currency
was effectively invisible in the other, and a rate change did not affect prices
entered in the opposite currency.

Finance already owned `exchange_rates` as history and the gateway already
cached the current row per currency, but the only way to record a USD→SYP rate
was a manual entry on the staff rates screen.

## Decision

1. **Price lists stay stored per `(item, currency, minQty)`; conversion happens
   at read and pricing time.** An explicit tier in the requested currency wins.
   When the item has no tier in that currency, the tier in the other configured
   currency is converted with the current official rate (`BASE` units per one
   `SECONDARY` unit), rounded `ROUND_HALF_UP` once at the target currency's
   decimals. Nothing is snapshotted on entry, so a rate change applies globally
   to every item, screen and new document immediately. A third currency is never
   converted. Without a rate the catalog falls back to the source-currency row
   and document pricing refuses the line as `no_price` rather than inventing a
   price.
2. **The gateway injects the rate from finance's cache.** Catalog reads and
   order/invoice/cash-sale pricing share the same conversion. Internal RPC
   messages carry an optional `conversionRate` (`BASE` per one `SECONDARY`
   unit); HTTP DTOs omit it, and `POST /v1/me/orders` refuses both `fxRate` and
   `conversionRate` with `422 forbidden_field`. For staff direct documents the
   gateway also defaults a missing `fxRate` (and cash-sale tender rate) for a
   non-base currency from the cache; an invoice raised from an order keeps the
   order's own rate and rejects a different one.
3. **Finance imports the USD→SYP parallel-market rate.** When
   `EXCHANGE_RATE_IMPORT_ENABLED=true` (the default), finance polls the keyless
   SP-Today snapshot (`https://sse.sp-today.com/snapshot`,
   `data.currencies["USD:damascus"].sell`) every
   `EXCHANGE_RATE_IMPORT_INTERVAL_SECONDS` (default 300, bounds 30–86400). A
   changed value is recorded as `IMPORTED` with the system actor and the same
   `finance.exchange-rate.updated.v1` outbox event as a manual entry, in the
   same transaction; an unchanged value is skipped, and any fetch or payload
   failure keeps the last recorded rate in force. The import runs independently
   of the broker, so an outage only delays publication. Manual rates remain
   available on the staff rates screen (`finance:read` / `rates:write`).
4. **Cluster egress stays default-deny.** A finance-only network policy allows
   TCP 443 to public addresses (excluding the private, link-local and loopback
   CIDRs) for the importer. The feature can be disabled with
   `EXCHANGE_RATE_IMPORT_ENABLED=false` on a network without internet egress.

## Consequences

- The customer catalog lists the same items under SYP and USD whenever a rate
  is cached, and a staff rate update changes every converted display and every
  new document at once. Confirmed documents keep the `fxRate` they stored.
- A missing rate degrades to the old source-currency catalog behavior and
  `no_price` on cross-currency document lines; staff can still enter an
  explicit rate on direct documents (with the existing deviation warning).
- The parallel-market rate is a third-party value: the importer validates it
  strictly and never overwrites history, so an upstream surprise can only leave
  the previous rate in force, never a bad one.
- Finance needs one internet egress path. A deployment without egress sets
  `EXCHANGE_RATE_IMPORT_ENABLED=false` and relies on manual entries.

## Verification

- `apps/sales/src/pricing/currency-conversion.spec.ts`,
  `document-pricing.spec.ts` and `catalog.service.spec.ts` cover both
  conversion directions, rounding at the target scale, explicit-tier
  precedence, the same catalog item set in both currencies and third-currency
  passthrough.
- `apps/finance/src/rates/exchange-rate-importer.spec.ts` and
  `exchange-rate-import.scheduler.spec.ts` cover snapshot parsing, dedupe,
  fetch/payload failures, pair gating, boot/interval/shutdown and the disabled
  switch; `rates.service.spec.ts` covers `importRate` and the history queries.
- `apps/gateway/src/sales/pricing-rates.spec.ts` and the forbidden-field suites
  cover cache lookup and the client-refused fields.
