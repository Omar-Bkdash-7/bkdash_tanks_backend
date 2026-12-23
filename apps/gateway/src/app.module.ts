import {
  MiddlewareConsumer,
  Module,
  NestModule,
  type DynamicModule,
  type Provider,
} from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { Reflector } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import type { ThrottlerStorage } from '@nestjs/throttler';
import type { Logger as PinoLogger } from 'pino';
import {
  ConfigModule,
  CorrelationIdMiddleware,
  HealthModule,
  LoggingModule,
  MetricsModule,
  type AppConfig,
} from '@bkdash/common';
import { JwtAuthGuard } from './auth/jwt-auth.guard.js';
import { JwtVerifier } from './auth/jwt-verifier.js';
import { PermissionsGuard } from './auth/permissions.guard.js';
import { RolesGuard } from './auth/roles.guard.js';
import type { GatewayAuthConfig } from './auth/gateway-auth.config.js';
import type { GatewayRuntimeConfig } from './gateway-runtime.config.js';
import { AppController } from './app.controller.js';
import { ConfigController } from './config/config.controller.js';
import { AuthController } from './identity/auth.controller.js';
import { DevicesController } from './devices/devices.controller.js';
import { AuthRpcClient } from './identity/auth-rpc.client.js';
import { UsersController } from './identity/users.controller.js';
import { DomainRpcClient } from './domain/domain-rpc.client.js';
import type { DomainRpcTransport } from './domain/domain-rpc.client.js';
import { CategoriesController } from './inventory/categories.controller.js';
import { ItemsController } from './inventory/items.controller.js';
import {
  MemoryItemListCache,
  RedisItemListCache,
  type ItemListCachePort,
} from './inventory/item-list-cache.js';
import { StockController } from './inventory/stock.controller.js';
import { StockAdjustmentsController } from './inventory/stock-adjustments.controller.js';
import { UnitsController } from './inventory/units.controller.js';
import { SuppliersController } from './procurement/suppliers.controller.js';
import { PurchaseInvoicesController } from './procurement/purchase-invoices.controller.js';
import { SupplierPaymentsController } from './procurement/supplier-payments.controller.js';
import { WorkersController } from './hr/workers.controller.js';
import { AttendanceController } from './hr/attendance.controller.js';
import { WageAdjustmentsController } from './hr/wage-adjustments.controller.js';
import { PayrollController } from './hr/payroll.controller.js';
import { CustomersController } from './sales/customers.controller.js';
import { PriceListsController } from './sales/price-lists.controller.js';
import { SalesReportsController } from './sales/reports.controller.js';
import { OrdersController } from './sales/orders.controller.js';
import { InvoicesController } from './sales/invoices.controller.js';
import { SalesPaymentsController } from './sales/payments.controller.js';
import { ReturnsController } from './sales/returns.controller.js';
import { MeController } from './sales/me.controller.js';
import { BomsController } from './production/boms.controller.js';
import { EquipmentController } from './production/equipment.controller.js';
import { FuelUsageController } from './production/fuel-usage.controller.js';
import { ProductionRunsController } from './production/production-runs.controller.js';
import { ProductionReportsController } from './production/production-reports.controller.js';
import {
  GatewayThrottlerGuard,
  buildThrottlerOptions,
} from './throttle/throttler.setup.js';
import { RedisThrottlerStorage } from './throttle/redis-throttler.storage.js';
import type { SessionRevocationStore } from './revocation/revocation.store.js';
import { RedisRevocationStore } from './revocation/redis-revocation.store.js';
import { SessionRevocationRunner } from './revocation/session-revocation.runner.js';
import { ExchangeRateCache } from './finance/exchange-rates.js';
import { ExchangeRatesController } from './finance/exchange-rates.controller.js';
import { ExchangeRateRunner } from './finance/exchange-rate.runner.js';
import { RateDeviationInterceptor } from './finance/rate-deviation.interceptor.js';
import { IdempotencyReplayInterceptor } from './http/idempotency-replay.interceptor.js';
import {
  MemoryIdempotencyStore,
  type IdempotencyReplayStore,
} from './http/idempotency-store.js';
import { RedisIdempotencyStore } from './http/redis-idempotency.store.js';
import { ReportsController } from './finance/reports.controller.js';
import {
  createGatewayRedisClient,
  type GatewayRedisClient,
} from './redis/gateway-redis.client.js';
import { AccountsController } from './finance/accounts.controller.js';
import { ExpensesController } from './finance/expenses.controller.js';
import { ExpenseCategoriesController } from './finance/expense-categories.controller.js';
import { TransfersController } from './finance/transfers.controller.js';
import { DashboardController } from './dashboard/dashboard.controller.js';
import { DashboardService } from './dashboard/dashboard.service.js';
import {
  MemoryReportCache,
  RedisReportCache,
  type ReportCachePort,
} from './finance/report-cache.js';
import {
  AUTH_RPC,
  DOMAIN_RPC,
  DOMAIN_RPC_TRANSPORT,
  EXCHANGE_RATES,
  GATEWAY_ACCESS_TOKEN_TTL,
  GATEWAY_RABBIT_URL,
  GATEWAY_REDIS_CLIENT,
  IDEMPOTENCY_STORE,
  ITEM_LIST_CACHE,
  OTP_RESEND_INTERVAL,
  RATE_DEVIATION_WARN_PERCENT,
  REPORT_CACHE,
  SESSION_REVOCATIONS,
  THROTTLER_STORAGE_INSTANCE,
} from './tokens.js';

/**
 * The gateway (docs/tasks/m1.md M1.7 + M1.8 + M1.9): the ONLY REST entry of
 * bkdash. It verifies JWTs locally with the auth public key — it has NO
 * database and registers NO readiness indicator (docs/design/16-libs.md) —
 * rate-limits through a SHARED Redis store, rejects sessions revoked via
 * `auth.session.revoked`, and since M1.9 exposes the identity surface
 * (`/v1/auth/*`, `/v1/users/*`) as RPC calls into auth.
 *
 * The security stack is global by construction: JwtAuthGuard →
 * GatewayThrottlerGuard → RolesGuard → PermissionsGuard run on EVERY route
 * (identity first — the throttler's per-USER scope needs the verified
 * claims — then rate limit, then role, then permission). `@Public`,
 * `@Roles`, `@RequirePermissions` and `@OtpRoute` opt a route out or narrow
 * it. The correlation-id middleware opens the AsyncLocalStorage scope every
 * log line and the error envelope report (16-libs.md).
 */
@Module({})
export class AppModule implements NestModule {
  /**
   * `main.ts` validates the environment first and shares the same
   * validated configs, logger and auth material with the framework.
   *
   * The M1.8 runtime needs REDIS: `GATEWAY_REDIS_URL` (read directly, the
   * same way auth reads `AUTH_REDIS_URL`) backs both the throttler's shared
   * store and the revocation keys. Tests without Redis pass the explicit
   * in-process overrides below — a boot with NEITHER fails fast, because a
   * silently per-instance rate limit / revocation store in production is
   * the exact bug this milestone exists to prevent (replicas MUST share).
   */
  static forRoot(options: {
    config: AppConfig;
    logger: PinoLogger;
    auth: GatewayAuthConfig;
    runtime: GatewayRuntimeConfig;
    /** Storage overrides for hosts/tests that do not want Redis. */
    throttlerStorage?: ThrottlerStorage;
    revocationStore?: SessionRevocationStore;
    /**
     * A domain transport for tests that exercise the routes without a broker
     * (the M5.4 hr route e2e). Production never passes one.
     */
    domainTransport?: DomainRpcTransport;
  }): DynamicModule {
    const redisUrl = process.env['GATEWAY_REDIS_URL'];

    let throttlerStorage: ThrottlerStorage;
    let revocations: SessionRevocationStore;
    // ONE shared Redis connection per gateway replica for all four
    // non-blocking stores (throttler, revocations, report cache, idempotency
    // replay): none of them issues a blocking command, so a connection per
    // store only multiplied sockets and handshakes as replicas grew.
    let sharedRedis: GatewayRedisClient | undefined;
    if (options.throttlerStorage || options.revocationStore) {
      // Explicit overrides (tests): both halves must come together — a
      // throttler without revocations would rate-limit against keys the
      // guard cannot see, and vice versa.
      if (!options.throttlerStorage || !options.revocationStore) {
        throw new Error(
          'AppModule.forRoot: throttlerStorage and revocationStore must be overridden together',
        );
      }
      throttlerStorage = options.throttlerStorage;
      revocations = options.revocationStore;
    } else if (redisUrl) {
      sharedRedis = createGatewayRedisClient(redisUrl, options.logger);
      throttlerStorage = new RedisThrottlerStorage({ client: sharedRedis });
      revocations = new RedisRevocationStore(
        { client: sharedRedis },
        options.logger,
      );
    } else {
      throw new Error(
        'AppModule.forRoot requires GATEWAY_REDIS_URL (production) or explicit ' +
          'throttlerStorage + revocationStore overrides (tests without Redis)',
      );
    }

    // The cached official rates (M5.6): one per app, primed at boot and
    // refreshed by the finance consumer (tests override the token).
    const exchangeRates = new ExchangeRateCache();

    // The reports cache (M5.9.1): Redis wherever the host has it; a test (or a
    // bare local boot without Redis) is served from memory instead, exactly as
    // the throttler and revocation stores are.
    const reportCache: ReportCachePort =
      options.throttlerStorage === undefined && sharedRedis !== undefined
        ? new RedisReportCache({ client: sharedRedis }, options.logger)
        : new MemoryReportCache();

    // The `Idempotency-Key` replay cache (P0.1): the SAME shared Redis the
    // throttler and revocations use. A test (or a bare local boot with the
    // explicit overrides) gets the in-process map; production never does,
    // because a per-replica cache would let a retry that lands on another
    // replica execute the mutation twice.
    const idempotencyStore: IdempotencyReplayStore =
      options.throttlerStorage === undefined && sharedRedis !== undefined
        ? new RedisIdempotencyStore({ client: sharedRedis })
        : new MemoryIdempotencyStore();

    // The item list cache (M2.11): the SAME shared Redis so a write on one
    // replica invalidates the list for every replica. A test boot without
    // Redis gets the in-process cache (same TTL, same invalidation contract).
    const itemListCache: ItemListCachePort =
      options.throttlerStorage === undefined && sharedRedis !== undefined
        ? new RedisItemListCache({ client: sharedRedis }, options.logger)
        : new MemoryItemListCache();

    const providers: Provider[] = [
      { provide: JwtVerifier, useValue: new JwtVerifier(options.auth) },
      // Registered for the shutdown hook (the owned Redis connections close;
      // the shared client closes once through its own provider below).
      { provide: THROTTLER_STORAGE_INSTANCE, useValue: throttlerStorage },
      { provide: SESSION_REVOCATIONS, useValue: revocations },
      { provide: GATEWAY_RABBIT_URL, useValue: options.runtime.rabbitUrl },
      {
        provide: GATEWAY_ACCESS_TOKEN_TTL,
        useValue: options.runtime.accessTokenTtlSeconds,
      },
      {
        provide: OTP_RESEND_INTERVAL,
        useValue: options.runtime.otpResendIntervalSeconds,
      },
      JwtAuthGuard,
      GatewayThrottlerGuard,
      RolesGuard,
      PermissionsGuard,
      SessionRevocationRunner,
      // M1.9: the identity routes' door to auth. Registered as the class so
      // its bootstrap/shutdown hooks own the broker channel, and exposed
      // under the port token the controllers inject.
      AuthRpcClient,
      { provide: AUTH_RPC, useExisting: AuthRpcClient },
      // M2.11: the inventory/procurement routes' door to the domain services
      // (one generic request/reply channel, contract schemas on both sides).
      DomainRpcClient,
      { provide: DOMAIN_RPC, useExisting: DomainRpcClient },
      { provide: EXCHANGE_RATES, useValue: exchangeRates },
      { provide: REPORT_CACHE, useValue: reportCache },
      { provide: IDEMPOTENCY_STORE, useValue: idempotencyStore },
      { provide: ITEM_LIST_CACHE, useValue: itemListCache },
      ...(sharedRedis === undefined
        ? []
        : [
            {
              provide: GATEWAY_REDIS_CLIENT,
              useValue: {
                onApplicationShutdown: (): void => sharedRedis?.disconnect(),
              },
            },
          ]),
      // M5.9.2: the live dashboard, composed from the services that own it.
      DashboardService,
      {
        provide: RATE_DEVIATION_WARN_PERCENT,
        useValue: options.runtime.rateDeviationWarnPercent,
      },
      ExchangeRateRunner,
      IdempotencyReplayInterceptor,
      // RateDeviation runs OUTSIDE the replay guard, so a replayed answer
      // still carries the current request's deviation warning header.
      { provide: APP_INTERCEPTOR, useClass: RateDeviationInterceptor },
      { provide: APP_INTERCEPTOR, useExisting: IdempotencyReplayInterceptor },
      ...(options.domainTransport === undefined
        ? []
        : [
            {
              provide: DOMAIN_RPC_TRANSPORT,
              useValue: options.domainTransport,
            },
          ]),
      // Global, in this order: identity first (the throttler's per-user
      // scope reads request.auth), then rate limit, then role, then
      // permission — each one narrows what the previous one let in.
      { provide: APP_GUARD, useExisting: JwtAuthGuard },
      { provide: APP_GUARD, useExisting: GatewayThrottlerGuard },
      { provide: APP_GUARD, useExisting: RolesGuard },
      { provide: APP_GUARD, useExisting: PermissionsGuard },
      { provide: Reflector, useValue: new Reflector() },
    ];

    return {
      module: AppModule,
      imports: [
        ConfigModule.forRoot({ config: options.config }),
        LoggingModule.forRoot({ logger: options.logger }),
        // M6.9: GET /metrics; the gateway has no database, so no
        // outbox age gauge here.
        MetricsModule.forRoot(),
        // No database: the gateway is ready when the broker and the shared
        // Redis store are reachable (M6.2).
        HealthModule.forRoot({
          ...(options.runtime.rabbitUrl
            ? { rabbitmq: options.runtime.rabbitUrl }
            : {}),
          ...(redisUrl ? { redis: redisUrl } : {}),
        }),
        // The rate limiter: TWO named throttlers (the general one per IP
        // and user, the stricter OTP one on @OtpRoute routes) over the
        // SHARED Redis store, keys `rl:{scope}:{key}` verbatim.
        ThrottlerModule.forRoot(
          buildThrottlerOptions({
            rateLimit: options.runtime.rateLimit,
            storage: throttlerStorage,
          }),
        ),
      ],
      controllers: [
        AppController,
        ConfigController,
        AuthController,
        DevicesController,
        UsersController,
        CategoriesController,
        ItemsController,
        StockController,
        StockAdjustmentsController,
        UnitsController,
        SuppliersController,
        PurchaseInvoicesController,
        SupplierPaymentsController,
        CustomersController,
        PriceListsController,
        SalesReportsController,
        OrdersController,
        InvoicesController,
        SalesPaymentsController,
        ReturnsController,
        MeController,
        WorkersController,
        AttendanceController,
        WageAdjustmentsController,
        PayrollController,
        EquipmentController,
        BomsController,
        ProductionRunsController,
        FuelUsageController,
        ProductionReportsController,
        AccountsController,
        ExchangeRatesController,
        ExpenseCategoriesController,
        ExpensesController,
        TransfersController,
        ReportsController,
        DashboardController,
      ],
      providers,
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    // Every request gets a correlation id carried by AsyncLocalStorage.
    consumer.apply(CorrelationIdMiddleware).forRoutes('*');
  }
}
