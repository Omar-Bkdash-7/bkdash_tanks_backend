/**
 * The gateway's view of finance's official rates (M5.6).
 *
 * It is a cache, not a store: finance owns `exchange_rates`, and the gateway
 * keeps the latest value per currency so an entry screen can be told — without a
 * round trip per keystroke — when the rate it was handed deviates from the
 * official one. The cache is primed over RPC at boot and refreshed by the
 * `finance.exchange-rate.updated.v1` consumer; when it has no value for a
 * currency the warning is simply not produced (the gateway never guesses).
 *
 * Values are strings on the wire; they are kept as strings here too and parsed
 * at the one place that compares them.
 */
export class ExchangeRateCache {
  private baseCurrency: string | null = null;
  private readonly rates = new Map<string, string>();

  setBaseCurrency(currency: string): void {
    this.baseCurrency = currency;
  }

  get base(): string | null {
    return this.baseCurrency;
  }

  set(currency: string, rate: string): void {
    this.rates.set(currency, rate);
  }

  /**
   * `BASE per one unit of currency` as the exact decimal string finance stored;
   * the base currency is worth one of itself. Pricing and conversion read this
   * form so no binary float ever touches a money calculation.
   */
  exact(currency: string): string | undefined {
    if (this.baseCurrency === currency) return '1';
    return this.rates.get(currency);
  }

  /** `BASE per one unit of currency`; the base currency is worth one of itself. */
  official(currency: string): number | undefined {
    const rate = this.exact(currency);
    return rate === undefined ? undefined : Number(rate);
  }

  clear(): void {
    this.rates.clear();
    this.baseCurrency = null;
  }
}
