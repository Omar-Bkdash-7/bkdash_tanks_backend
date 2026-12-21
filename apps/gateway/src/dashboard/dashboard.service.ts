import { Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { CONFIG, businessDate, type AppConfig } from '@bkdash/common';
import {
  FINANCE_ACCOUNTS_LIST_RPC,
  FINANCE_REPORTS_PROFIT_LOSS_RPC,
  INVENTORY_STOCK_BALANCES_LIST_RPC,
  PROCUREMENT_SUPPLIERS_OPEN_INVOICES_RPC,
  SALES_CUSTOMERS_EXPOSURE_RPC,
  balancesListMessageSchema,
  balancesListResponseSchema,
  financeAccountsListMessageSchema,
  financeAccountsListResponseSchema,
  financeProfitLossReportSchema,
  financeReportPeriodMessageSchema,
  openInvoicesMessageSchema,
  openInvoicesResponseSchema,
  salesExposureMessageSchema,
  salesExposureResponseSchema,
  type BalancesListResponse,
  type FinanceAccountsListResponse,
  type FinanceProfitLossReport,
  type OpenInvoicesResponse,
  type SalesExposureResponse,
} from '@bkdash/contracts';
import { decimalOf } from '@bkdash/money';
import { Decimal } from 'decimal.js';
import type { ZodType } from 'zod';
import { DOMAIN_RPC, EXCHANGE_RATES, REPORT_CACHE } from '../tokens.js';
import {
  DomainRpcTimeoutException,
  type DomainRpcPort,
} from '../domain/domain-rpc.port.js';
import type { ExchangeRateCache } from '../finance/exchange-rates.js';
import type { ReportCachePort } from '../finance/report-cache.js';
import {
  dashboardResponseSchema,
  type DashboardAccounts,
  type DashboardCustomers,
  type DashboardFailure,
  type DashboardResponse,
  type DashboardStock,
  type DashboardSuppliers,
  type DashboardTodaySales,
} from './dashboard.schemas.js';

/** How long one service may take before its part is marked missing. */
export const DASHBOARD_RPC_TIMEOUT_MS = 2_000;

/** The dashboard is live, so its cache is shorter than a report's. */
export const DASHBOARD_CACHE_TTL_SECONDS = 10;

/** The account list is read in one page (a factory has a handful). */
const ACCOUNTS_LIMIT = 100;

/**
 * Balances are read page by page to sum the stock's value: the cap keeps a
 * dashboard from turning into an unbounded crawl, and the part says when it was
 * hit.
 */
const STOCK_PAGE_SIZE = 100;
const STOCK_MAX_PAGES = 10;
/** How many stock-page RPCs may be in flight at once on a cache miss. */
const STOCK_PAGE_CONCURRENCY = 4;

type Part<T> = { ok: true; data: T } | { ok: false; reason: DashboardFailure };

/**
 * The live dashboard (M5.9.2, 10-finance.md rule 2): the numbers a screen shows
 * on load, each from the service that owns it, in parallel and with a
 * per-service timeout.
 *
 * The composition is deliberately forgiving. A service that is down or slow
 * does not fail the dashboard: its part comes back `{ ok: false, reason }`, the
 * other four still render, and `partial` says so. That is why the calls are
 * `Promise.all` over parts that never reject, not `Promise.allSettled` over
 * calls that do.
 *
 * The cache is the reports' short Redis cache under its own key: only a
 * COMPLETE dashboard is kept, so a service's recovery shows up as soon as the
 * next request rather than at the end of the TTL.
 */
@Injectable()
export class DashboardService {
  private readonly baseCurrency: string;
  private readonly secondaryCurrency: string;
  private readonly timeZone: string;

  constructor(
    @Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort,
    @Inject(REPORT_CACHE) private readonly cache: ReportCachePort,
    @Inject(EXCHANGE_RATES) private readonly exchangeRates: ExchangeRateCache,
    @Inject(CONFIG) config: AppConfig,
  ) {
    this.baseCurrency = config.baseCurrency;
    this.secondaryCurrency = config.secondaryCurrency;
    this.timeZone = config.factoryTimezone;
  }

  async snapshot(): Promise<DashboardResponse> {
    const day = businessDate(this.timeZone);
    const key = `dashboard:${this.baseCurrency}:${day}`;

    const cached = await this.cache.get(key);
    if (cached !== null) {
      const parsed = dashboardResponseSchema.safeParse(JSON.parse(cached));
      if (parsed.success) return parsed.data;
      // A stale shape is a miss, never an error.
    }

    const response = await this.collect(day);
    if (!response.partial) {
      await this.cache.set(
        key,
        JSON.stringify(response),
        DASHBOARD_CACHE_TTL_SECONDS,
      );
    }
    return response;
  }

  /** Runs the five parts at once; none of them can reject. */
  private async collect(day: string): Promise<DashboardResponse> {
    const [customers, suppliers, stock, accounts, todaySales] = await Promise.all([
      this.part(() => this.customersPart()),
      this.part(() => this.suppliersPart(day)),
      this.part(() => this.stockPart()),
      this.part(() => this.accountsPart()),
      this.part(() => this.todaySalesPart(day)),
    ]);

    const parts = [customers, suppliers, stock, accounts, todaySales];
    return {
      generatedAt: new Date().toISOString(),
      businessDate: day,
      baseCurrency: this.baseCurrency,
      partial: parts.some((part) => !part.ok),
      customers,
      suppliers,
      stock,
      accounts,
      todaySales,
    };
  }

  /** One part, with its failure reduced to the reason a screen can show. */
  private async part<T>(run: () => Promise<T>): Promise<Part<T>> {
    try {
      return { ok: true, data: await run() };
    } catch (error) {
      return { ok: false, reason: failureReason(error) };
    }
  }

  /** 08-sales.md rule 1: every customer's balances, summed in base. */
  private async customersPart(): Promise<DashboardCustomers> {
    const rate = this.officialRate(this.secondaryCurrency);
    const reply = await this.call<SalesExposureResponse>({
      queue: SALES_CUSTOMERS_EXPOSURE_RPC,
      request: salesExposureMessageSchema,
      payload: rate === undefined ? {} : { fxRate: rate },
      response: salesExposureResponseSchema,
    });
    if (!reply.ok) {
      throw new Error(`sales refused the exposure: ${reply.reason}`);
    }
    return {
      totalExposureBase: reply.totalExposureBase,
      customers: reply.customers.length,
      overLimit: reply.customers.filter((customer) => customer.overLimit).length,
      fxRate: reply.fxRate,
    };
  }

  /** 06-procurement.md: what is still open on the suppliers' invoices. */
  private async suppliersPart(day: string): Promise<DashboardSuppliers> {
    const reply = await this.call<OpenInvoicesResponse>({
      queue: PROCUREMENT_SUPPLIERS_OPEN_INVOICES_RPC,
      request: openInvoicesMessageSchema,
      payload: { asOf: day },
      response: openInvoicesResponseSchema,
    });
    return { payables: reply.totals, buckets: reply.buckets };
  }

  /**
   * The stock's value at the current average. The gateway asks for the cost
   * fields explicitly: this route is the reports surface, and `reports:read`
   * already gated the request.
   */
  private async stockPart(): Promise<DashboardStock> {
    const first = await this.fetchStockPage(0);
    const pages: BalancesListResponse[] = [first];
    const pageSize = first.balances.length;
    let truncated = false;

    if (pageSize > 0 && pageSize < first.total) {
      const totalPages = Math.ceil(first.total / pageSize);
      const wantedPages = Math.min(totalPages, STOCK_MAX_PAGES);
      truncated = totalPages > STOCK_MAX_PAGES;
      const offsets = Array.from(
        { length: wantedPages - 1 },
        (_, index) => (index + 1) * pageSize,
      );
      const remaining = await mapWithConcurrency(
        offsets,
        STOCK_PAGE_CONCURRENCY,
        (offset) => this.fetchStockPage(offset),
      );
      pages.push(...remaining);
    } else if (pageSize === 0 && first.total > 0) {
      // The owner reports rows but returned none: nothing more can be read.
      truncated = true;
    }

    let items = 0;
    let lowStock = 0;
    let value = new Decimal(0);
    for (const reply of pages) {
      for (const row of reply.balances) {
        items += 1;
        if (row.lowStock) lowStock += 1;
        value = value.plus(decimalOf(row.valueBase ?? 0));
      }
    }

    return { items, lowStock, valueBase: value.toFixed(2), truncated };
  }

  /** One stock-balance page with the cost fields checked. */
  private async fetchStockPage(offset: number): Promise<BalancesListResponse> {
    const reply = await this.call<BalancesListResponse>({
      queue: INVENTORY_STOCK_BALANCES_LIST_RPC,
      request: balancesListMessageSchema,
      payload: {
        permissions: ['costs:read'],
        lowStockOnly: false,
        limit: STOCK_PAGE_SIZE,
        offset,
      },
      response: balancesListResponseSchema,
    });
    if (!reply.costsVisible) {
      throw new Error('inventory answered without the cost fields');
    }
    return reply;
  }

  /** Rule 1: a balance is the sum of its account's ledger, per currency. */
  private async accountsPart(): Promise<DashboardAccounts> {
    const reply = await this.call<FinanceAccountsListResponse>({
      queue: FINANCE_ACCOUNTS_LIST_RPC,
      request: financeAccountsListMessageSchema,
      payload: { isActive: true, limit: ACCOUNTS_LIMIT, offset: 0 },
      response: financeAccountsListResponseSchema,
    });

    const totals = new Map<string, Decimal>();
    for (const account of reply.accounts) {
      totals.set(
        account.currency,
        (totals.get(account.currency) ?? new Decimal(0)).plus(
          decimalOf(account.balance),
        ),
      );
    }

    return {
      accounts: reply.accounts.map((account) => ({
        accountId: account.accountId,
        code: account.code,
        name: account.name,
        currency: account.currency,
        balance: account.balance,
      })),
      totals: [...totals.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([currency, balance]) => ({
          currency,
          balance: balance.toFixed(2),
        })),
      truncated: reply.total > reply.accounts.length,
    };
  }

  /** Today's invoiced revenue, from finance's `sales.invoiced` projection. */
  private async todaySalesPart(day: string): Promise<DashboardTodaySales> {
    const reply = await this.call<FinanceProfitLossReport>({
      queue: FINANCE_REPORTS_PROFIT_LOSS_RPC,
      request: financeReportPeriodMessageSchema,
      payload: { from: day, to: day },
      response: financeProfitLossReportSchema,
    });
    return { revenueBase: reply.revenue };
  }

  /** One RPC with the dashboard's timeout, parsed on both sides. */
  private call<T>(options: {
    queue: string;
    request: ZodType;
    payload: unknown;
    response: ZodType;
  }): Promise<T> {
    return this.rpc.call<T>({
      ...options,
      timeoutMs: DASHBOARD_RPC_TIMEOUT_MS,
    });
  }

  /** The cached official rate as the contract's decimal string, when known. */
  private officialRate(currency: string): string | undefined {
    const rate = this.exchangeRates.official(currency);
    return rate === undefined ? undefined : rate.toFixed(6);
  }
}

/** Runs `run` over `items` with at most `limit` calls in flight at once. */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(1, limit), items.length) },
    async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        results[index] = await run(items[index]!);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

/** The reason a part is missing, from the exception the RPC layer threw. */
function failureReason(error: unknown): DashboardFailure {
  if (error instanceof ServiceUnavailableException) return 'unavailable';
  if (error instanceof DomainRpcTimeoutException) return 'timeout';
  return 'failed';
}
