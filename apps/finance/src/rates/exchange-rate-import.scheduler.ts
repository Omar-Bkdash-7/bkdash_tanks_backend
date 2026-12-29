import {
  Inject,
  Injectable,
  Optional,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { CONFIG, LOGGER, type AppConfig } from '@bkdash/common';
import { OutboxService } from '@bkdash/outbox';
import type { Logger as PinoLogger } from 'pino';
import type { PrismaService } from '../prisma/prisma.service.js';
import { ExchangeRateImporter } from './exchange-rate-importer.js';
import { RatesService } from './rates.service.js';

/**
 * Runs the automatic exchange-rate import at finance boot and then on its
 * configured interval. The schedule is independent of the broker: a fetched
 * rate is written with its outbox row even while RabbitMQ is down, and the
 * outbox worker publishes it when the connection returns.
 *
 * Disabled when `exchangeRateImport` is absent (test config literals) or
 * `enabled` is false (`EXCHANGE_RATE_IMPORT_ENABLED=false`).
 */
@Injectable()
export class ExchangeRateImportScheduler
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private interval?: ReturnType<typeof setInterval>;
  private initial?: ReturnType<typeof setTimeout>;
  private importer?: ExchangeRateImporter;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(CONFIG) private readonly config?: AppConfig,
    @Optional() @Inject(LOGGER) private readonly logger?: PinoLogger,
  ) {}

  onApplicationBootstrap(): void {
    const settings = this.config?.exchangeRateImport;
    if (settings === undefined || !settings.enabled) {
      return;
    }
    if (
      this.config?.baseCurrency !== 'SYP' ||
      this.config?.secondaryCurrency !== 'USD'
    ) {
      this.logger?.warn(
        {
          baseCurrency: this.config?.baseCurrency,
          secondaryCurrency: this.config?.secondaryCurrency,
        },
        'finance.exchange_rate.import_skipped_currency_pair',
      );
      return;
    }

    const outbox = new OutboxService();
    const rates = new RatesService(this.prisma, {
      baseCurrency: this.config.baseCurrency,
      outbox,
    });
    this.importer = new ExchangeRateImporter({
      rates,
      baseCurrency: this.config.baseCurrency,
      secondaryCurrency: this.config.secondaryCurrency,
      url: settings.url,
      ...(this.logger === undefined ? {} : { logger: this.logger }),
    });

    const intervalMs = settings.intervalSeconds * 1_000;
    this.initial = setTimeout(() => {
      void this.tick();
    }, 0);
    this.interval = setInterval(() => {
      void this.tick();
    }, intervalMs);
    this.initial.unref?.();
    this.interval.unref?.();

    this.logger?.info(
      {
        url: settings.url,
        intervalSeconds: settings.intervalSeconds,
      },
      'finance.exchange_rate.import_scheduled',
    );
  }

  private async tick(): Promise<void> {
    if (this.running || this.importer === undefined) return;
    this.running = true;
    try {
      await this.importer.importOnce();
    } catch (error) {
      this.logger?.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'finance.exchange_rate.import_failed',
      );
    } finally {
      this.running = false;
    }
  }

  onApplicationShutdown(): void {
    if (this.initial !== undefined) clearTimeout(this.initial);
    if (this.interval !== undefined) clearInterval(this.interval);
    this.initial = undefined;
    this.interval = undefined;
    this.importer = undefined;
  }
}
