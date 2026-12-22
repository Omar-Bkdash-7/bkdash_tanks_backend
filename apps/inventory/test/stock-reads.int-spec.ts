import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { INVENTORY_STOCK_LOW_EVENT } from '@bkdash/contracts';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import type { Prisma } from '../src/generated/prisma/client.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import type { ItemImageStorage } from '../src/catalog/item-image.storage.js';
import { StockEngine, type StockMovementRequest } from '../src/stock/stock-engine.js';
import { StockReadsService } from '../src/stock/stock-reads.service.js';

const SOURCE_ID = '0190f0aa-0000-7000-8000-0000000000bb';
const BUSINESS_DATE = '2026-01-15';

/**
 * M2.5 verification (docs/tasks/m2.md): balances with
 * `available = onHand - reserved`, the ledger with date/type/source filters,
 * the advisory availability check, `unitCostBase` hidden without
 * `costs:read`, and the low-stock alert published once per crossing and
 * again only after a recovery above the threshold.
 */
describe('stock reads and alerts (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let postgres: StartedPostgres;
  let reads: StockReadsService;
  const engine = new StockEngine();

  const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

  function runLoop(mode: 'migrate-deploy' | 'db-seed'): void {
    const result = spawnSync(
      process.execPath,
      ['scripts/prisma-loop.mjs', mode, 'inventory'],
      {
        cwd: repoRoot,
        env: { ...process.env, INVENTORY_DATABASE_URL: postgres.url },
        encoding: 'utf8',
      },
    );
    if (result.status !== 0) {
      throw new Error(
        `prisma-loop ${mode} failed:\n${result.stdout}\n${result.stderr}`,
      );
    }
  }

  let counter = 0;
  async function createItem(options: {
    allowNegative?: boolean;
    minStockLevel?: string;
    type?: 'RAW_MATERIAL' | 'TRADED_GOOD';
  } = {}): Promise<{ id: string; sku: string }> {
    counter += 1;
    const item = await prisma.item.create({
      data: {
        sku: `READ-${counter}`,
        type: options.type ?? 'RAW_MATERIAL',
        name: `Read item ${counter}`,
        unitCode: 'KG',
        allowNegative: options.allowNegative ?? true,
        ...(options.minStockLevel === undefined
          ? {}
          : { minStockLevel: options.minStockLevel }),
      },
    });
    return { id: item.id, sku: item.sku };
  }

  async function apply(requests: StockMovementRequest[]): Promise<void> {
    await prisma.$transaction((tx: Prisma.TransactionClient) =>
      engine.apply(tx, requests),
    );
  }

  function inbound(
    itemId: string,
    quantity: string,
    unitCostBase: string,
    seq: number,
    businessDate: string = BUSINESS_DATE,
  ): StockMovementRequest {
    return {
      itemId,
      type: 'PURCHASE',
      quantity,
      unitCostBase,
      sourceType: 'PURCHASE_INVOICE',
      sourceId: SOURCE_ID,
      sourceLineId: itemId,
      seq,
      businessDate,
    };
  }

  function outbound(
    itemId: string,
    quantity: string,
    seq: number,
  ): StockMovementRequest {
    return {
      itemId,
      type: 'SALE',
      quantity,
      sourceType: 'SALES_INVOICE',
      sourceId: SOURCE_ID,
      sourceLineId: itemId,
      seq,
      businessDate: BUSINESS_DATE,
    };
  }

  /** The alert rows of ONE item (other tests in the file alert their own). */
  async function stockLowRows(itemId: string) {
    return prisma.outboxEvent.findMany({
      where: { type: INVENTORY_STOCK_LOW_EVENT, aggregateId: itemId },
      orderBy: { occurredAt: 'asc' },
    });
  }

  beforeAll(async () => {
    postgres = await startPostgres();
    runLoop('migrate-deploy');
    runLoop('db-seed');

    const moduleRef = await Test.createTestingModule({
      imports: [PrismaModule.forRoot({ url: postgres.url })],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);
    reads = new StockReadsService({ prisma });
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  describe('balances', () => {
    it('returns onHand, reserved and available = onHand - reserved', async () => {
      const item = await createItem();
      await apply([inbound(item.id, '10', '5', 1)]);
      await prisma.stockBalance.update({
        where: { itemId: item.id },
        data: { reserved: '3' },
      });

      const response = await reads.listBalances({ permissions: [], lowStockOnly: false, limit: 50, offset: 0 });
      const row = response.balances.find((balance) => balance.itemId === item.id);
      expect(row).toBeDefined();
      expect(row!.onHand).toBe('10');
      expect(row!.reserved).toBe('3');
      expect(row!.available).toBe('7');
      expect(row!.unitCode).toBe('KG');
      expect(row!.lowStock).toBe(false);
      expect(row!.minStockLevel).toBeNull();
      expect(row!.lastMovementAt).not.toBeNull();
    });

    it('carries the image key and signs the image URL when storage is configured', async () => {
      const item = await createItem();
      await apply([inbound(item.id, '10', '5', 1)]);
      await prisma.item.update({
        where: { id: item.id },
        data: { imageKey: 'items/balance.png' },
      });

      const unsigned = await reads.listBalances({ permissions: [], lowStockOnly: false, limit: 50, offset: 0 });
      const unsignedRow = unsigned.balances.find((balance) => balance.itemId === item.id)!;
      expect(unsignedRow.imageKey).toBe('items/balance.png');
      expect(unsignedRow.imageUrl).toBeNull();

      const storage: ItemImageStorage = {
        put: async () => undefined,
        remove: async () => undefined,
        signedUrl: async (key) => `https://media.test/${key}`,
      };
      const signedReads = new StockReadsService({ prisma, storage });
      const signed = await signedReads.listBalances({ permissions: [], lowStockOnly: false, limit: 50, offset: 0 });
      const signedRow = signed.balances.find((balance) => balance.itemId === item.id)!;
      expect(signedRow.imageUrl).toBe('https://media.test/items/balance.png');
    });

    it('hides every cost field without costs:read and shows it with it', async () => {
      const item = await createItem();
      await apply([inbound(item.id, '10', '5', 1)]);

      const hidden = await reads.listBalances({ permissions: [], lowStockOnly: false, limit: 50, offset: 0 });
      const hiddenRow = hidden.balances.find((balance) => balance.itemId === item.id)!;
      expect(hidden.costsVisible).toBe(false);
      expect('avgCostBase' in hiddenRow).toBe(false);
      expect('valueBase' in hiddenRow).toBe(false);

      const shown = await reads.listBalances({ permissions: ['costs:read'], lowStockOnly: false, limit: 50, offset: 0 });
      const shownRow = shown.balances.find((balance) => balance.itemId === item.id)!;
      expect(shown.costsVisible).toBe(true);
      expect(shownRow.avgCostBase).toBe('5');
      expect(shownRow.valueBase).toBe('50');
    });

    it('filters by type, search and lowStockOnly, and counts the same set', async () => {
      const low = await createItem({ minStockLevel: '10', type: 'TRADED_GOOD' });
      const high = await createItem({ minStockLevel: '1', type: 'TRADED_GOOD' });
      await apply([inbound(low.id, '4', '2', 1)]);
      await apply([inbound(high.id, '4', '2', 1)]);

      const filtered = await reads.listBalances({
        type: 'TRADED_GOOD',
        lowStockOnly: true,
        permissions: [],
        limit: 50,
        offset: 0,
      });
      expect(filtered.balances.map((row) => row.itemId)).toContain(low.id);
      expect(filtered.balances.map((row) => row.itemId)).not.toContain(high.id);
      expect(filtered.total).toBe(filtered.balances.length);
      expect(filtered.balances.every((row) => row.type === 'TRADED_GOOD')).toBe(true);
      expect(filtered.balances.every((row) => row.lowStock)).toBe(true);

      const bySku = await reads.listBalances({
        search: low.sku,
        permissions: [],
        lowStockOnly: false,
        limit: 50,
        offset: 0,
      });
      expect(bySku.balances).toHaveLength(1);
      expect(bySku.balances[0].itemId).toBe(low.id);
    });
  });

  describe('ledger', () => {
    it('filters by item, type, source and business date, newest first', async () => {
      const item = await createItem();
      await apply([inbound(item.id, '10', '5', 1)]);
      await apply([outbound(item.id, '-2', 2)]);

      const all = await reads.listLedger({
        itemId: item.id,
        permissions: [],
        limit: 50,
        offset: 0,
      });
      expect(all.total).toBe(2);
      expect(all.movements.map((row) => row.type)).toEqual(['SALE', 'PURCHASE']);
      expect(all.movements[0].quantity).toBe('-2');
      expect(all.movements[0].balanceAfter).toBe('8');

      const sales = await reads.listLedger({
        itemId: item.id,
        type: 'SALE',
        permissions: [],
        limit: 50,
        offset: 0,
      });
      expect(sales.total).toBe(1);
      expect(sales.movements[0].sourceType).toBe('SALES_INVOICE');

      const purchases = await reads.listLedger({
        sourceType: 'PURCHASE_INVOICE',
        sourceId: SOURCE_ID,
        itemId: item.id,
        permissions: [],
        limit: 50,
        offset: 0,
      });
      expect(purchases.total).toBe(1);

      const inRange = await reads.listLedger({
        itemId: item.id,
        from: BUSINESS_DATE,
        to: BUSINESS_DATE,
        permissions: [],
        limit: 50,
        offset: 0,
      });
      expect(inRange.total).toBe(2);

      const outOfRange = await reads.listLedger({
        itemId: item.id,
        from: '2026-02-01',
        permissions: [],
        limit: 50,
        offset: 0,
      });
      expect(outOfRange.total).toBe(0);
    });

    it('hides unitCostBase, valueBase and avgCostAfter without costs:read', async () => {
      const item = await createItem();
      await apply([inbound(item.id, '10', '5', 1)]);

      const hidden = await reads.listLedger({
        itemId: item.id,
        permissions: [],
        limit: 50,
        offset: 0,
      });
      expect(hidden.costsVisible).toBe(false);
      expect('unitCostBase' in hidden.movements[0]).toBe(false);
      expect('valueBase' in hidden.movements[0]).toBe(false);
      expect('avgCostAfter' in hidden.movements[0]).toBe(false);

      const shown = await reads.listLedger({
        itemId: item.id,
        permissions: ['costs:read'],
        limit: 50,
        offset: 0,
      });
      expect(shown.movements[0].unitCostBase).toBe('5');
      expect(shown.movements[0].valueBase).toBe('50');
      expect(shown.movements[0].avgCostAfter).toBe('5');
    });
  });

  describe('availability.check', () => {
    it('answers availability net of reservations and the per-line verdict', async () => {
      const item = await createItem();
      await apply([inbound(item.id, '10', '5', 1)]);
      await prisma.stockBalance.update({
        where: { itemId: item.id },
        data: { reserved: '3' },
      });

      const short = await reads.checkAvailability({
        lines: [{ itemId: item.id, quantity: '8' }],
      });
      expect(short.ok).toBe(true);
      if (!short.ok) return;
      expect(short.lines[0]).toMatchObject({
        itemId: item.id,
        onHand: '10',
        reserved: '3',
        available: '7',
        requested: '8',
        sufficient: false,
      });
      expect(short.allSufficient).toBe(false);

      const covered = await reads.checkAvailability({
        lines: [
          { itemId: item.id, quantity: '7' },
          { itemId: item.id, quantity: '1' },
        ],
      });
      expect(covered.ok).toBe(true);
      if (!covered.ok) return;
      expect(covered.lines.map((line) => line.sufficient)).toEqual([true, true]);
      expect(covered.allSufficient).toBe(true);
    });

    it('answers unknown_item for an id that does not exist', async () => {
      const unknown = '0190f0aa-0000-7000-8000-0000000000cc';
      const response = await reads.checkAvailability({
        lines: [{ itemId: unknown, quantity: '1' }],
      });
      expect(response).toEqual({
        ok: false,
        reason: 'unknown_item',
        itemIds: [unknown],
      });
    });
  });

  describe('low-stock alert', () => {
    it('publishes once per crossing despite several movements, and again after a recovery', async () => {
      const item = await createItem({ minStockLevel: '10' });

      // 20: above the threshold, no alert.
      await apply([inbound(item.id, '20', '5', 1)]);
      expect(await stockLowRows(item.id)).toHaveLength(0);
      expect((await prisma.stockBalance.findUniqueOrThrow({ where: { itemId: item.id } })).lowStockAlertedAt).toBeNull();

      // 8: crossing — exactly one event, lowStockAlertedAt set.
      await apply([outbound(item.id, '-12', 2)]);
      let rows = await stockLowRows(item.id);
      expect(rows).toHaveLength(1);
      expect(rows[0].payload).toMatchObject({
        itemId: item.id,
        sku: item.sku,
        onHand: '8',
        minStockLevel: '10',
      });
      expect(rows[0].aggregateType).toBe('StockBalance');
      expect(rows[0].aggregateId).toBe(item.id);
      const alerted = await prisma.stockBalance.findUniqueOrThrow({ where: { itemId: item.id } });
      expect(alerted.lowStockAlertedAt).not.toBeNull();

      // 7: still below, no second event.
      await apply([outbound(item.id, '-1', 3)]);
      expect(await stockLowRows(item.id)).toHaveLength(1);

      // 17: recovered above the threshold — the marker is cleared, no event.
      await apply([inbound(item.id, '10', '5', 4)]);
      expect(await stockLowRows(item.id)).toHaveLength(1);
      expect(
        (await prisma.stockBalance.findUniqueOrThrow({ where: { itemId: item.id } }))
          .lowStockAlertedAt,
      ).toBeNull();

      // 6: crossing again — a second, new alert.
      await apply([outbound(item.id, '-11', 5)]);
      rows = await stockLowRows(item.id);
      expect(rows).toHaveLength(2);
      expect(rows[1].payload).toMatchObject({ itemId: item.id, onHand: '6' });
    });

    it('does not alert for an item without a threshold', async () => {
      const item = await createItem();
      await apply([inbound(item.id, '1', '5', 1)]);
      await apply([outbound(item.id, '-1', 2)]);
      expect(await stockLowRows(item.id)).toHaveLength(0);
    });
  });
});
