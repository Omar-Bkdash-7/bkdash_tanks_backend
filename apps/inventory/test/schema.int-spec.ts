import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

// Relative imports on purpose: the test exercises the inventory service's OWN
// PrismaService and its migration (the M1.1 pattern of record).
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

/**
 * M2.1 verification (docs/tasks/m2.md): the inventory migration creates the
 * nine tables of docs/design/05-inventory.md beside the six common ones, the
 * hand-written CHECK constraints reject a zero-quantity movement and a
 * negative `reserved`, the unique `idempotencyKey` rejects a duplicate
 * movement, the pg_trgm index behind the Arabic name search exists, and the
 * units seed (KG, TON, L, PCS) is idempotent.
 */
describe('inventory schema + units seed (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let postgres: StartedPostgres;

  const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

  /** The seed runs through the repository's own path. */
  function runSeed(): ReturnType<typeof spawnSync> {
    return spawnSync(process.execPath, ['scripts/prisma-loop.mjs', 'db-seed', 'inventory'], {
      cwd: repoRoot,
      env: { ...process.env, INVENTORY_DATABASE_URL: postgres.url },
      encoding: 'utf8',
    });
  }

  /** Runs a write that must fail and returns the database's own message. */
  async function rejection(write: Promise<unknown>): Promise<string> {
    try {
      await write;
    } catch (error) {
      return String(error);
    }
    throw new Error('expected the database to reject this write');
  }

  beforeAll(async () => {
    postgres = await startPostgres();

    // "A test app applies its migration": the repository's own deploy path.
    const deployed = spawnSync(
      process.execPath,
      ['scripts/prisma-loop.mjs', 'migrate-deploy', 'inventory'],
      {
        cwd: repoRoot,
        env: { ...process.env, INVENTORY_DATABASE_URL: postgres.url },
        encoding: 'utf8',
      },
    );
    if (deployed.status !== 0) {
      throw new Error(`prisma migrate deploy failed:\n${deployed.stdout}\n${deployed.stderr}`);
    }

    const moduleRef = await Test.createTestingModule({
      imports: [PrismaModule.forRoot({ url: postgres.url })],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  it('creates the nine inventory tables beside the six common ones', async () => {
    const rows = await prisma.$queryRawUnsafe<Array<{ table_name: string }>>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
       ORDER BY table_name`,
    );
    const tables = rows
      .map((row) => row['table_name'])
      .filter((name) => name !== '_prisma_migrations')
      .sort();
    expect(tables).toEqual([
      'audit_trail',
      'document_sequences',
      'idempotency_keys',
      'item_categories',
      'items',
      'outbox_events',
      'processed_messages',
      'status_history',
      'stock_adjustment_lines',
      'stock_adjustments',
      'stock_balances',
      'stock_movements',
      'stock_reservations',
      'tank_specs',
      'units',
    ]);
  });

  it('seeds the four units and is idempotent', async () => {
    const first = runSeed();
    expect(first.status).toBe(0);
    expect(first.stdout).toContain('4 unit(s) created (KG, TON, L, PCS)');

    const second = runSeed();
    expect(second.status).toBe(0);
    expect(second.stdout).toContain('seed: units already present (4 rows)');

    const units = await prisma.unit.findMany({ orderBy: { code: 'asc' } });
    expect(units.map((unit) => unit.code)).toEqual(['KG', 'L', 'PCS', 'TON']);
    expect(units.map((unit) => unit.kind).sort()).toEqual(['COUNT', 'VOLUME', 'WEIGHT', 'WEIGHT']);
    const kg = units.find((unit) => unit.code === 'KG');
    expect(kg?.itemTypes).toEqual(['RAW_MATERIAL', 'CONSUMABLE', 'TRADED_GOOD']);
    const litre = units.find((unit) => unit.code === 'L');
    expect(litre?.itemTypes).toContain('FINISHED_GOOD');
  });

  it('rejects a zero-quantity movement with the CHECK constraint', async () => {
    const item = await createItem('SKU-ZERO');
    const message = await rejection(
      prisma.stockMovement.create({
        data: {
          itemId: item.id,
          type: 'OPENING',
          quantity: 0,
          unitCostBase: 1000,
          valueBase: 0,
          balanceAfter: 0,
          avgCostAfter: 1000,
          sourceType: 'STOCK_ADJUSTMENT',
          sourceId: item.id,
          idempotencyKey: 'STOCK_ADJUSTMENT:' + item.id + ':-:1',
          businessDate: new Date('2026-11-16'),
        },
      }),
    );
    expect(message).toContain('stock_movements_quantity_non_zero');
  });

  it('rejects a duplicate idempotencyKey with the unique constraint', async () => {
    const item = await createItem('SKU-DUP');
    const key = `STOCK_ADJUSTMENT:${item.id}:-:1`;
    const movement = {
      itemId: item.id,
      type: 'OPENING' as const,
      quantity: 5,
      unitCostBase: 1000,
      valueBase: 5000,
      balanceAfter: 5,
      avgCostAfter: 1000,
      sourceType: 'STOCK_ADJUSTMENT' as const,
      sourceId: item.id,
      idempotencyKey: key,
      businessDate: new Date('2026-11-16'),
    };
    await prisma.stockMovement.create({ data: movement });

    const message = await rejection(prisma.stockMovement.create({ data: movement }));
    expect(message).toContain('stock_movements_idempotency_key_key');
  });

  it('rejects a negative reserved quantity on the balance', async () => {
    const item = await createItem('SKU-RES');
    const message = await rejection(
      prisma.stockBalance.update({
        where: { itemId: item.id },
        data: { reserved: -1 },
      }),
    );
    expect(message).toContain('stock_balances_reserved_non_negative');
  });

  it('indexes the item name with pg_trgm for the Arabic search', async () => {
    const rows = await prisma.$queryRawUnsafe<Array<{ indexname: string; indexdef: string }>>(
      `SELECT indexname, indexdef FROM pg_indexes
       WHERE schemaname = 'public' AND tablename = 'items'`,
    );
    const trgm = rows.find((row) => row.indexdef.includes('gin_trgm_ops'));
    expect(trgm).toBeDefined();
    expect(trgm?.indexdef).toContain('USING gin');
    expect(trgm?.indexdef).toContain('name');

    // The extension itself is what makes the index type possible.
    const extension = await prisma.$queryRawUnsafe<Array<{ extname: string }>>(
      `SELECT extname FROM pg_extension WHERE extname = 'pg_trgm'`,
    );
    expect(extension).toHaveLength(1);
  });

  it('carries the designed unique indexes on items', async () => {
    const rows = await prisma.$queryRawUnsafe<Array<{ indexname: string; indexdef: string }>>(
      `SELECT indexname, indexdef FROM pg_indexes
       WHERE schemaname = 'public' AND tablename = 'items'
       ORDER BY indexname`,
    );
    const names = rows.map((row) => row.indexname);
    expect(names).toEqual(
      expect.arrayContaining([
        'items_sku_key',
        'items_barcode_key',
        'items_type_is_active_idx',
        'items_category_id_idx',
        'items_group_code_idx',
      ]),
    );
    for (const unique of ['items_sku_key', 'items_barcode_key']) {
      const def = rows.find((row) => row.indexname === unique)?.indexdef ?? '';
      expect(def).toContain('UNIQUE');
    }
  });

  /** An item of the seeded KG unit, with its balance row. */
  async function createItem(sku: string) {
    const item = await prisma.item.create({
      data: {
        sku,
        type: 'RAW_MATERIAL',
        // Real Arabic text, written as escapes so the file stays ASCII.
        name: '\u0645\u0627\u062f\u0629 \u062e\u0627\u0645 \u0644\u0644\u0627\u062e\u062a\u0628\u0627\u0631',
        unitCode: 'KG',
        allowNegative: true,
      },
    });
    await prisma.stockBalance.create({ data: { itemId: item.id } });
    return item;
  }
});
