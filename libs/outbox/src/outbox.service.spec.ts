import { describe, expect, it, vi } from 'vitest';
import { makeEventEnvelope, type EventEnvelope } from '@bkdash/contracts';
import { OutboxService, type OutboxScope } from './outbox.service.js';
import { OUTBOX_NOTIFY_CHANNEL } from './wakeup.js';

function envelope(overrides: Partial<EventEnvelope> = {}): EventEnvelope {
  return makeEventEnvelope({
    type: 'sales.invoice.confirmed.v1',
    version: 1,
    occurredAt: '2026-11-02T09:00:00.000Z',
    producer: 'sales',
    correlationId: 'corr-1',
    causationId: '01a19104-8651-78a5-bbd6-dc8a35ffadb8',
    actor: { userId: '01a19104-8651-78a5-bbd6-dc8a35ffadb9', role: 'accountant' },
    data: { invoiceId: 'inv-1', totalValueBase: '7500000' },
    ...overrides,
  });
}

function scope(): OutboxScope {
  return { aggregateType: 'Invoice', aggregateId: '01a19104-8651-78a5-bbd6-dc8a35ffadb0' };
}

/** Transaction double recording raw calls in order. */
function makeTx() {
  const calls: { op: string; query: string; values: unknown[] }[] = [];
  return {
    calls,
    tx: {
      $queryRawUnsafe: vi.fn(async (query: string, ...values: unknown[]) => {
        calls.push({ op: 'query', query, values });
        return [];
      }),
      $executeRawUnsafe: vi.fn(async (query: string, ...values: unknown[]) => {
        calls.push({ op: 'execute', query, values });
        return calls.length;
      }),
    },
  };
}

describe('OutboxService.add', () => {
  it('writes the row in the caller transaction with row id = event id and notifies the outbox channel', async () => {
    const { tx, calls } = makeTx();
    const service = new OutboxService();
    const event = envelope();

    await service.add(tx, event, scope());

    expect(calls).toHaveLength(1);
    expect(calls[0].op).toBe('execute');
    expect(calls[0].query).toContain('WITH inserted AS');
    expect(calls[0].query).toContain('INSERT INTO outbox_events');
    // snake_case mapped columns of 03-common-tables.md, in order
    expect(calls[0].query).toContain(
      '(id, aggregate_type, aggregate_id, type, version, payload, headers, occurred_at)',
    );
    // SQL NOTIFY functions run inside the caller's transaction: Postgres
    // delivers the notification only if the business transaction commits.
    expect(calls[0].query).toContain(
      'SELECT pg_notify($9::text, \'\') FROM inserted',
    );
    expect(calls[0].values[0]).toBe(event.id); // row id = event id
    expect(calls[0].values[1]).toBe('Invoice');
    expect(calls[0].values[4]).toBe(1);
    // payload and headers are serialized JSON
    expect(JSON.parse(String(calls[0].values[5]))).toEqual(event.data);
    const headers = JSON.parse(String(calls[0].values[6]));
    expect(headers).toEqual({
      correlationId: 'corr-1',
      causationId: '01a19104-8651-78a5-bbd6-dc8a35ffadb8',
      actor: { userId: expect.any(String), role: 'accountant' },
    });
    expect(calls[0].values[7]).toBe('2026-11-02T09:00:00.000Z');
    expect(calls[0].values[8]).toBe(OUTBOX_NOTIFY_CHANNEL);
  });

  it('omits causationId from headers when the envelope has none', async () => {
    const { tx, calls } = makeTx();
    await new OutboxService().add(tx, envelope({ causationId: undefined }), scope());
    const headers = JSON.parse(String(calls[0].values[6]));
    expect('causationId' in headers).toBe(false);
  });

  it('rejects an invalid envelope before touching the transaction', async () => {
    const { tx } = makeTx();
    const broken = { type: 'not-an-event-name' } as never as EventEnvelope;
    await expect(new OutboxService().add(tx, broken, scope())).rejects.toThrow();
    expect(tx.$executeRawUnsafe).not.toHaveBeenCalled();
  });

  it('rejects an out-of-range aggregate type before touching the transaction', async () => {
    const { tx } = makeTx();
    const wide: OutboxScope = {
      aggregateType: 'X'.repeat(41),
      aggregateId: '01a19104-8651-78a5-bbd6-dc8a35ffadb0',
    };
    await expect(new OutboxService().add(tx, envelope(), wide)).rejects.toThrow(
      /1\.\.40/,
    );
    expect(tx.$executeRawUnsafe).not.toHaveBeenCalled();
  });

  it('rejects a non-uuid aggregate id before touching the transaction', async () => {
    const { tx } = makeTx();
    const bad: OutboxScope = { aggregateType: 'Invoice', aggregateId: 'not-a-uuid' };
    await expect(new OutboxService().add(tx, envelope(), bad)).rejects.toThrow(
      /UUID/,
    );
    expect(tx.$executeRawUnsafe).not.toHaveBeenCalled();
  });

  it('fails when the INSERT is not applied exactly once', async () => {
    const { tx } = makeTx();
    tx.$executeRawUnsafe = vi.fn(async () => 0);
    await expect(new OutboxService().add(tx, envelope(), scope())).rejects.toThrow(
      /affected 0 rows/,
    );
  });
});
