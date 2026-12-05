-- P0.3: `GET /v1/exchange-rates/history` pages the whole log by
-- (effective_at, id), newest first, and the currency is optional. The existing
-- `exchange_rates_currency_effective_at_idx` leads with the currency, so an
-- unfiltered page could not be read in order and was sorted after the fact.
-- This index is the sort key itself, which is also the keyset cursor's shape.
CREATE INDEX "exchange_rates_effective_at_id_idx" ON "exchange_rates"("effective_at" DESC, "id" DESC);
