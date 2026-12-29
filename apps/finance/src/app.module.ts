import {
  MiddlewareConsumer,
  Module,
  NestModule,
  type DynamicModule,
  type Provider,
} from '@nestjs/common';
import type { Logger as PinoLogger } from 'pino';
import {
  CorrelationIdMiddleware,
  ConfigModule,
  HealthModule,
  LoggingModule,
  MetricsModule,
  type AppConfig,
} from '@bkdash/common';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { ExchangeRateImportScheduler } from './rates/exchange-rate-import.scheduler.js';
import {
  FINANCE_RPC_RABBIT_URL,
  FinanceRpcRunner,
} from './rpc/finance-rpc.runner.js';

/**
 * The finance app (docs/tasks/m5.md M5.5). `main.ts` validates the environment
 * first and shares the same validated config and logger with the framework.
 *
 * The database side (Prisma, the `finance.*` queues) is provided ONLY when a
 * connection string is passed, so bare boots — the generated e2e and unit
 * tests — keep working without one (the M1.4 opt-in pattern). A broker URL is
 * optional even then.
 */
@Module({})
export class AppModule implements NestModule {
  static forRoot(options: {
    config: AppConfig;
    logger: PinoLogger;
    /** `DATABASE_URL` in production; Testcontainers override it in tests. */
    prismaUrl?: string;
    /** The `finance.*` queues' broker (absent → no RPC serving). */
    rabbitUrl?: string;
  }): DynamicModule {
    const prismaUrl = options.prismaUrl ?? process.env['DATABASE_URL'];
    const rabbitUrl =
      options.rabbitUrl ?? process.env['FINANCE_RABBITMQ_URL'];
    const imports: DynamicModule[] = [
      ConfigModule.forRoot({ config: options.config }),
      LoggingModule.forRoot({ logger: options.logger }),
      // M6.9: GET /metrics and the request counter.
      MetricsModule.forRoot(prismaUrl ? { postgresUrl: prismaUrl } : {}),
      // Readiness follows the dependencies the pod actually serves from
      // (M6.2): a stopped database or broker turns /health/ready into a 503.
      HealthModule.forRoot({
        ...(prismaUrl ? { postgres: prismaUrl } : {}),
        ...(rabbitUrl ? { rabbitmq: rabbitUrl } : {}),
      }),
    ];
    const providers: Provider[] = [AppService];
    if (prismaUrl) {
      imports.push(PrismaModule.forRoot({ url: prismaUrl }));
      providers.push(
        {
          provide: FINANCE_RPC_RABBIT_URL,
          useValue: rabbitUrl,
        },
        FinanceRpcRunner,
        ExchangeRateImportScheduler,
      );
    }

    return {
      module: AppModule,
      imports,
      controllers: [AppController],
      providers,
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    // Every request gets a correlation id carried by AsyncLocalStorage.
    consumer.apply(CorrelationIdMiddleware).forRoutes('*');
  }
}
