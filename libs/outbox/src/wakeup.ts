/**
 * Postgres NOTIFY channel for committed outbox rows. `OutboxService.add`
 * notifies it in the business transaction (delivery happens on commit), so a
 * worker listening on the same database wakes immediately instead of waiting
 * for the safety poll. Payload is empty: one wakeup covers the whole batch.
 */
export const OUTBOX_NOTIFY_CHANNEL = 'bkdash_outbox_events';

/**
 * Optional event-driven wakeup source for {@link OutboxWorker}. The worker
 * still runs its safety poll so missed notifications cannot lose rows.
 */
export interface OutboxWakeupSource {
  /**
   * Starts listening and calls `onWake` whenever new work may exist. Must not
   * block (connection setup happens in the background). Recoverable listener
   * failures are reported through `onError`; the source keeps reconnecting.
   */
  start(onWake: () => void, onError?: (error: unknown) => void): void;
  /** Stops listening and releases any connection/timers. Idempotent. */
  stop(): Promise<void>;
}
