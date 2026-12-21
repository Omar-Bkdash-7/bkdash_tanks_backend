import {
  FINANCE_EXCHANGE_RATE_UPDATED_EVENT,
  financeExchangeRateUpdatedDataSchema,
  type EventEnvelope,
} from '@bkdash/contracts';
import { EventConsumer, type EventConsumerOptions } from '@bkdash/messaging';
import type { Logger as PinoLogger } from 'pino';
import type { ExchangeRateCache } from './exchange-rates.js';

/**
 * The consumer of `finance.exchange-rate.updated.v1` (docs/tasks/m5.md M5.6):
 * the gateway's durable queue `gateway.finance` (the `<consumer>.<producer>`
 * naming of the shared topology), bound to `finance.exchange-rate.updated.*`.
 *
 * One row, one value: a new rate replaces the cached one for its currency, so
 * the next document that carries a rate is judged against the rate the operator
 * just entered — not against the one the gateway booted with.
 *
 * The base class owns the retry policy (delay queues, then the DLQ): a
 * temporarily failing cache write is not a reason to lose the update.
 */
export class ExchangeRateConsumer extends EventConsumer {
  constructor(
    channel: import('amqplib').ConfirmChannel,
    private readonly cache: ExchangeRateCache,
    private readonly logger?: PinoLogger,
    options?: EventConsumerOptions,
  ) {
    super(
      channel,
      'gateway.finance',
      'gateway.finance.dlq',
      undefined,
      options,
    );
  }

  protected async handleEnvelope(envelope: EventEnvelope): Promise<void> {
    if (envelope.type !== FINANCE_EXCHANGE_RATE_UPDATED_EVENT) {
      // The queue is bound to the one pattern; anything else is a topology
      // mistake — log it and ack (the retry policy must not spin on it).
      this.logger?.warn(
        { type: envelope.type },
        'gateway.exchange_rate.unexpected_event',
      );
      return;
    }

    const data = financeExchangeRateUpdatedDataSchema.parse(envelope.data);
    this.cache.set(data.currency, data.rate);
    this.logger?.info(
      { correlationId: envelope.correlationId, currency: data.currency },
      'gateway.exchange_rate.refreshed',
    );
  }
}
