-- Retention sweeps delete by age or expiry (ADR-072). Keep each batched
-- DELETE index-backed instead of scanning the whole table.
CREATE INDEX "outbox_events_published_at_idx" ON "outbox_events"("published_at");
CREATE INDEX "processed_messages_processed_at_idx" ON "processed_messages"("processed_at");
CREATE INDEX "idempotency_keys_expires_at_idx" ON "idempotency_keys"("expires_at");
CREATE INDEX "auth_events_created_at_idx" ON "auth_events"("created_at");
