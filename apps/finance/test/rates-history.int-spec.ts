import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { OutboxService } from '@bkdash/outbox';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import { RatesService } from '../src/rates/rates.service.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

/**
 * P0.3's evidence for `GET /v1/exchange-rates/history`, against a real
 * Postgres: the keyset paging is a database property, not a wire property, so
 * the unit spec's "the service asked for the right query" is not enough.
 *
 * What the route promises and this file proves:
 *
 * - forward paging visits every row exactly once and ends on `nextCursor:
 *   null`; `id` breaks a tie inside one `effectiveAt`, so a correction entered
 *   in the same second is neither duplicated nor skipped;
 * - a rate recorded between two pages does not shift the second page (an
 *   offset would);
 * - `currency` narrows, `from`/`to` bound `effectiveAt` inclusively, and a
 *   future-dated rate is in the log while `current` still prices from today;
 * - the unfiltered page is read in index order: the composite
 *   `(effective_at DESC, id DESC)` index serves the sort, and the plan has no
 *   `Sort` node of its own.
 */
describe('exchange-rate history paging (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let rates: RatesService;
  let postgres: StartedPostgres;

  const actor = { userId: randomUUID() };
  const baseCurrency = 'SYP';

  interface SeededRow {
    id: string;
    currency: string;
    rate: string;
    effectiveAt: Date;
  }

  /** Every row this test wrote, so an expectation is derived, not guessed. */
  const rows: SeededRow[] = [];

  /** 2026-11-20T08:00Z plus `minutes`. */
  const instant = (minutes: number): Date =>
    new Date(Date.UTC(2026, 10, 20, 8, minutes, 0));

  const compareIds = (a: string, b: string): number =>
    a === b ? 0 : a < b ? -1 : 1;

  async function addRate(
    currency: string,
    rate: string,
    effectiveAt: Date,
    id: string = randomUUID(),
  ): Promise<SeededRow> {
    await prisma.exchangeRate.create({
      data: {
        id,
        currency,
        rate,
        effectiveAt,
        source: 'MANUAL',
        createdBy: actor.userId,
      },
    });
    const row = { id, currency, rate, effectiveAt };
    rows.push(row);
    return row;
  }

  /** What the route must answer, derived from what was written. */
  function expectedNewestFirst(
    filter: { currency?: string; from?: Date; to?: Date } = {},
  ): SeededRow[] {
    return rows
      .filter((row) => filter.currency === undefined || row.currency === filter.currency)
      .filter((row) => filter.from === undefined || row.effectiveAt >= filter.from)
      .filter((row) => filter.to === undefined || row.effectiveAt <= filter.to)
      .sort(
        (a, b) =>
          b.effectiveAt.getTime() - a.effectiveAt.getTime() ||
          -compareIds(a.id, b.id),
      );
  }

  beforeAll(async () => {
    postgres = await startPostgres();
    const migrated = spawnSync(
      process.execPath,
      ['scripts/prisma-loop.mjs', 'migrate-deploy', 'finance'],
      {
        cwd: repoRoot,
        env: { ...process.env, FINANCE_DATABASE_URL: postgres.url },
        encoding: 'utf8',
      },
    );
    if (migrated.status !== 0) {
      throw new Error(
        `prisma-loop migrate-deploy failed:\n${migrated.stdout}\n${migrated.stderr}`,
      );
    }

    const moduleRef = await Test.createTestingModule({
      imports: [PrismaModule.forRoot({ url: postgres.url })],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);
    rates = new RatesService(prisma, {
      baseCurrency,
      outbox: new OutboxService(),
    });

    // Two currencies over six instants, a correction in the same second, and
    // one rate queued for the future.
    await addRate('USD', '15000', instant(1));
    await addRate('USD', '15100', instant(2));
    await addRate('USD', '15200', instant(3));
    await addRate('USD', '15300', instant(4));
    await addRate('USD', '15400', instant(5));
    await addRate('USD', '15500', instant(6));
    await addRate('EUR', '16000', instant(2));
    await addRate('EUR', '16100', instant(5));
    // Same `effectiveAt`, two ids: only `id` can order these two.
    await addRate('USD', '15250', instant(3), '0190f0aa-0000-7000-8000-000000000001');
    await addRate('USD', '15260', instant(3), '0190f0aa-0000-7000-8000-000000000002');
    await addRate('USD', '17000', new Date('2027-01-01T00:00:00.000Z'));
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  it('visits every row once, newest first, and ends on a null cursor', async () => {
    const expected = expectedNewestFirst();
    const collected: string[] = [];
    let cursor: string | undefined;
    let pages = 0;

    do {
      const page = await rates.history({
        limit: 3,
        ...(cursor === undefined ? {} : { cursor }),
      });
      expect(page.rates.length).toBeLessThanOrEqual(3);
      // A page is ordered on its own, not only as part of the whole walk.
      for (let index = 1; index < page.rates.length; index += 1) {
        const previous = Date.parse(page.rates[index - 1]?.effectiveAt ?? '');
        const current = Date.parse(page.rates[index]?.effectiveAt ?? '');
        expect(previous).toBeGreaterThanOrEqual(current);
      }
      collected.push(...page.rates.map((row) => row.id));
      cursor = page.nextCursor ?? undefined;
      pages += 1;
      if (pages > 20) {
        throw new Error('paging did not terminate');
      }
    } while (cursor !== undefined);

    expect(collected).toEqual(expected.map((row) => row.id));
    expect(new Set(collected).size).toBe(collected.length);
    expect(pages).toBe(Math.ceil(expected.length / 3));
  });

  it('offers a next cursor only when another row exists', async () => {
    const total = expectedNewestFirst().length;
    const fullPage = await rates.history({ limit: 2 });
    expect(fullPage.rates).toHaveLength(2);
    expect(fullPage.nextCursor).not.toBeNull();

    // One row fewer than the page size is the last page: no cursor, because
    // the extra row read found nothing behind it.
    const lastPage = await rates.history({ limit: total });
    expect(lastPage.rates).toHaveLength(total);
    expect(lastPage.nextCursor).toBeNull();
  });

  it('breaks a tie inside one effectiveAt on id', async () => {
    const at = instant(3);
    const page = await rates.history({
      limit: 50,
      from: at.toISOString(),
      to: at.toISOString(),
    });

    // `from`/`to` are inclusive, so the whole second is one page: the rate
    // recorded first, the correction, and the two rows that share the instant.
    expect(new Set(page.rates.map((row) => row.rate))).toEqual(
      new Set(['15200', '15250', '15260']),
    );
    const ids = page.rates.map((row) => row.id);
    expect(ids.indexOf('0190f0aa-0000-7000-8000-000000000002')).toBeLessThan(
      ids.indexOf('0190f0aa-0000-7000-8000-000000000001'),
    );
    expect(page.nextCursor).toBeNull();
  });

  it('does not shift a page when a rate is recorded between two pages', async () => {
    const gbp: SeededRow[] = [];
    for (let minute = 0; minute < 5; minute += 1) {
      gbp.push(await addRate('GBP', '17000', instant(minute)));
    }

    const first = await rates.history({ currency: 'GBP', limit: 2 });
    expect(first.rates.map((row) => row.id)).toEqual([gbp[4]?.id, gbp[3]?.id]);
    const cursor = first.nextCursor;
    if (cursor === null) throw new Error('expected a second page');

    // The log moves while someone is reading it: this is the case an offset
    // gets wrong (the new row pushes everything one place down).
    const queued = await addRate('GBP', '17100', instant(30));

    const second = await rates.history({ currency: 'GBP', limit: 2, cursor });
    expect(second.rates.map((row) => row.id)).toEqual([gbp[2]?.id, gbp[1]?.id]);
    expect(second.rates.map((row) => row.id)).not.toContain(queued.id);

    const third = await rates.history({
      currency: 'GBP',
      limit: 2,
      cursor: second.nextCursor ?? undefined,
    });
    expect(third.rates.map((row) => row.id)).toEqual([gbp[0]?.id]);
    expect(third.nextCursor).toBeNull();

    // Read from the top afterwards, the queued row is there — it was never
    // hidden, only after the page being read.
    const restarted = await rates.history({ currency: 'GBP', limit: 10 });
    expect(restarted.rates.map((row) => row.id)).toEqual([
      queued.id,
      gbp[4]?.id,
      gbp[3]?.id,
      gbp[2]?.id,
      gbp[1]?.id,
      gbp[0]?.id,
    ]);
  });

  it('narrows by currency and bounds effectiveAt inclusively', async () => {
    const eur = await rates.history({ currency: 'EUR', limit: 50 });
    expect(new Set(eur.rates.map((row) => row.currency))).toEqual(new Set(['EUR']));
    expect(eur.rates.map((row) => row.rate)).toEqual(['16100', '16000']);

    const window = await rates.history({
      currency: 'USD',
      from: instant(2).toISOString(),
      to: instant(4).toISOString(),
      limit: 50,
    });
    // Both bounds are inclusive: instant(2) and instant(4) are in, instant(1)
    // and instant(5) are out.
    expect(new Set(window.rates.map((row) => row.rate))).toEqual(
      new Set(['15100', '15200', '15250', '15260', '15300']),
    );
    const instants = window.rates.map((row) => row.effectiveAt);
    expect(instants[0]).toBe(instant(4).toISOString());
    expect(instants.at(-1)).toBe(instant(2).toISOString());
    expect(window.nextCursor).toBeNull();
  });

  it('shows a future-dated rate in the log and keeps it out of current', async () => {
    const log = await rates.history({ currency: 'USD', limit: 50 });
    expect(log.rates[0]).toMatchObject({
      currency: 'USD',
      rate: '17000',
      effectiveAt: '2027-01-01T00:00:00.000Z',
    });

    const current = await rates.current({});
    const usd = current.rates.find((rate) => rate.currency === 'USD');
    // 2027 is still a queued rate: today's screens price from 2026-11-20.
    expect(usd?.effectiveAt).toBe(instant(6).toISOString());
    expect(current.rates.map((rate) => rate.currency).sort()).toEqual([
      'EUR',
      // GBP was seeded by the paging test above; every currency the log holds
      // has one current rate.
      'GBP',
      'USD',
    ]);
  });

  /**
   * The plan, not a duration: a timing assertion would flake on a shared
   * runner, while "the index serves the order and there is no Sort" is the
   * property the index exists for. The table is seeded large enough that a
   * sorted read would be visibly more work than 51 index rows.
   */
  it('reads an unfiltered page in index order, with no sort', async () => {
    const base = instant(0).getTime();
    await prisma.exchangeRate.createMany({
      data: Array.from({ length: 3_000 }, (_, index) => ({
        currency: index % 2 === 0 ? 'USD' : 'EUR',
        rate: '15000',
        effectiveAt: new Date(base + index * 60_000),
        source: 'MANUAL' as const,
        createdBy: actor.userId,
      })),
    });
    await prisma.$executeRawUnsafe('ANALYZE "exchange_rates"');

    const firstPage = await explain(
      'SELECT "id","currency","rate","effective_at" FROM "exchange_rates" ' +
        'WHERE "effective_at" <= $1 ORDER BY "effective_at" DESC, "id" DESC LIMIT 51',
      new Date(),
    );
    expect(firstPage.indexes).toContain('exchange_rates_effective_at_id_idx');
    expect(firstPage.sorts).toEqual([]);

    // The cursor's predicate is an OR; it must still be read in index order
    // rather than collected and re-sorted.
    const cursor = await rates.history({ limit: 10 });
    const decoded = Buffer.from(cursor.nextCursor ?? '', 'base64url').toString('utf8');
    const [effectiveAt, id] = decoded.split('|');
    expect(effectiveAt).toBeDefined();
    expect(id).toBeDefined();

    const nextPage = await explain(
      'SELECT "id","currency","rate","effective_at" FROM "exchange_rates" ' +
        'WHERE ("effective_at" < $1 OR ("effective_at" = $1 AND "id" < $2::uuid)) ' +
        'ORDER BY "effective_at" DESC, "id" DESC LIMIT 51',
      new Date(effectiveAt ?? ''),
      id,
    );
    expect(nextPage.indexes).toContain('exchange_rates_effective_at_id_idx');
    expect(nextPage.sorts).toEqual([]);
  });

  async function explain(
    sql: string,
    ...parameters: unknown[]
  ): Promise<{ indexes: string[]; sorts: string[][] }> {
    const rows = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`,
      ...parameters,
    );
    const raw = rows[0]?.['QUERY PLAN'];
    const document = (
      typeof raw === 'string' ? JSON.parse(raw) : raw
    ) as Array<{ Plan: PlanNode }>;
    const plan = document[0]?.Plan;
    if (plan === undefined) {
      throw new Error('EXPLAIN returned no plan');
    }
    const nodes = flatten(plan);
    return {
      indexes: nodes
        .map((node) => node['Index Name'])
        .filter((name): name is string => typeof name === 'string'),
      sorts: nodes
        .filter((node) => node['Node Type'] === 'Sort')
        .map((node) => node['Sort Key'] ?? []),
    };
  }
});

interface PlanNode {
  'Node Type': string;
  'Index Name'?: string;
  'Sort Key'?: string[];
  Plans?: PlanNode[];
  [key: string]: unknown;
}

function flatten(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap((child) => flatten(child))];
}
