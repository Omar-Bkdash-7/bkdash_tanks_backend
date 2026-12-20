import { Inject, Injectable, Optional } from '@nestjs/common';
import { LOGGER } from '@bkdash/common';
import {
  FINANCE_EXCHANGE_RATES_CURRENT_RPC,
  financeExchangeRatesCurrentMessageSchema,
  financeExchangeRatesCurrentResponseSchema,
  type FinanceExchangeRatesCurrentResponse,
} from '@bkdash/contracts';
import {
  MessagingSupervisor,
  setupTopology,
  type MessagingSession,
} from '@bkdash/messaging';
import type { ChannelModel } from 'amqplib';
import type { Logger as PinoLogger } from 'pino';
import { ExchangeRateConsumer } from './exchange-rate.consumer.js';
import type { ExchangeRateCache } from './exchange-rates.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { DOMAIN_RPC, EXCHANGE_RATES, GATEWAY_RABBIT_URL } from '../tokens.js';

/** The gateway's queue over the finance-produced events (topology naming). */
const BINDINGS = [
  {
    consumer: 'gateway',
    producer: 'finance',
    patterns: ['finance.exchange-rate.updated.*'],
  },
] as const;

/**
 * Keeps the gateway's cached official rates current (M5.6):
 *
 * - one amqplib connection at bootstrap, the idempotent topology of the shared
 *   messaging lib (the durable queue `gateway.finance` + its DLQ), then the
 *   `finance.exchange-rate.updated` consumer writing the cache;
 * - a priming read over `finance.exchange-rates.current`, so the gateway has
 *   today's rates immediately instead of waiting for the next change.
 *
 * A missing broker token makes it a no-op — brokerless boots (the bare
 * unit/e2e specs) are legitimate; the cache then stays empty and no warning is
 * produced, which is the honest state.
 */
@Injectable()
export class ExchangeRateRunner {
  private supervisor?: MessagingSupervisor;

  constructor(
    @Inject(EXCHANGE_RATES) private readonly cache: ExchangeRateCache,
    @Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort,
    @Inject(GATEWAY_RABBIT_URL) @Optional()
    private readonly rabbitUrl?: string,
    @Optional() @Inject(LOGGER) private readonly logger?: PinoLogger,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.rabbitUrl) {
      return; // Brokerless boot.
    }
    const supervisor = new MessagingSupervisor({
      url: this.rabbitUrl,
      scope: 'gateway.exchange-rates',
      ...(this.logger ? { logger: this.logger } : {}),
      session: (connection) => this.open(connection),
    });
    this.supervisor = supervisor;
    await supervisor.start();
    await this.prime();
  }

  /** Loads the current official rates once, so the cache starts warm. */
  private async prime(): Promise<void> {
    try {
      const current = await this.rpc.call<FinanceExchangeRatesCurrentResponse>({
        queue: FINANCE_EXCHANGE_RATES_CURRENT_RPC,
        request: financeExchangeRatesCurrentMessageSchema,
        payload: {},
        response: financeExchangeRatesCurrentResponseSchema,
      });
      this.cache.setBaseCurrency(current.baseCurrency);
      for (const rate of current.rates) {
        this.cache.set(rate.currency, rate.rate);
      }
      this.logger?.info(
        { rates: current.rates.length },
        'gateway.exchange_rate.primed',
      );
    } catch (error) {
      // Finance may not be up yet; the consumer fills the cache on the next
      // rate change, and until then no warning is produced.
      this.logger?.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'gateway.exchange_rate.prime_failed',
      );
    }
  }

  private async open(connection: ChannelModel): Promise<MessagingSession> {
    const channel = await connection.createConfirmChannel();
    channel.on('error', (err: Error) => {
      this.logger?.error(
        { err: err.message },
        'gateway.exchange_rate.channel_error',
      );
    });

    await setupTopology(channel, {
      bindings: BINDINGS.map((binding) => ({
        ...binding,
        patterns: [...binding.patterns],
      })),
    });

    const consumer = new ExchangeRateConsumer(channel, this.cache, this.logger);
    await consumer.start();

    this.logger?.info(
      { queue: 'gateway.finance', event: 'finance.exchange-rate.updated.*' },
      'gateway.exchange_rate.consuming',
    );

    return {
      stop: async () => {
        // Cancel, then let the event already delivered finish its write
        // before the channel closes (M6.2).
        await consumer.stop().catch(() => undefined);
        // A channel killed by the broker never settles its close promise — cap
        // it (the M1.3 transport lesson).
        await Promise.race([
          channel.close().catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
        ]);
      },
    };
  }

  async onApplicationShutdown(): Promise<void> {
    await this.supervisor?.stop().catch(() => undefined);
    this.supervisor = undefined;
  }
}
