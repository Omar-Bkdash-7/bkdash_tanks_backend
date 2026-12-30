import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { OutboxService } from '@bkdash/outbox';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

// Relative imports on purpose: the test exercises the inventory service's OWN
// catalogue (the M1.1 pattern of record).
import { CategoriesService } from '../src/catalog/categories.service.js';
import type { ItemImageStorage } from '../src/catalog/item-image.storage.js';
import { ItemsService } from '../src/catalog/items.service.js';
import { UnitsService } from '../src/catalog/units.service.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import {
  CategoriesRpcHandlers,
  ItemsRpcHandlers,
  UnitsRpcHandlers,
} from '../src/rpc/catalog-rpc.handlers.js';

/** A valid actor id (the audit columns are uuids; nothing authenticates it). */
const ACTOR = { userId: '0190f0aa-0000-7000-8000-000000000001' };

/**
 * Real Arabic text for the name search, written as Unicode escapes so this
 * file carries no non-Latin letters (the repository's source rule). The bytes
 * the database receives are ordinary Arabic: "tank water" and "tank".
 */
const TANK_WATER_NAME = '\u062e\u0632\u0627\u0646 \u0645\u0627\u0621';
const TANK_NAME_PART = '\u062e\u0632\u0627\u0646';

/** A real 1x1 PNG: enough bytes to pass the signature check. */
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64',
);

class FakeImageStorage implements ItemImageStorage {
  readonly objects = new Map<string, { body: Buffer; contentType: string }>();
  readonly removed: string[] = [];

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    this.objects.set(key, { body, contentType });
  }

  async remove(key: string): Promise<void> {
    this.removed.push(key);
    this.objects.delete(key);
  }

  async signedUrl(key: string): Promise<string | null> {
    return `https://media.test/${key}`;
  }
}

/**
 * M2.2 verification (docs/tasks/m2.md): items CRUD with tank specs,
 * categories, the catalogue search over an Arabic name, `sku`/`unitCode`
 * immutability once a movement exists, archiving instead of deleting, the
 * `inventory.items.resolve` answer for an archived item, and the
 * `inventory.item.changed.v1` outbox rows each write commits.
 */
describe('inventory items and categories (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let postgres: StartedPostgres;
  let items: ItemsRpcHandlers;
  let categories: CategoriesRpcHandlers;
  let units: UnitsRpcHandlers;
  let storage: FakeImageStorage;

  const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

  function runLoop(mode: 'migrate-deploy' | 'db-seed'): void {
    const result = spawnSync(process.execPath, ['scripts/prisma-loop.mjs', mode, 'inventory'], {
      cwd: repoRoot,
      env: { ...process.env, INVENTORY_DATABASE_URL: postgres.url },
      encoding: 'utf8',
    });
    if (result.status !== 0) {
      throw new Error(`prisma-loop ${mode} failed:\n${result.stdout}\n${result.stderr}`);
    }
  }

  /** The outbox rows of an item, oldest first (payload = the event data). */
  function outboxRows(
    itemId: string,
  ): Promise<Array<{ type: string; payload: { changeType?: string } }>> {
    return prisma.$queryRaw`
      SELECT type, payload FROM outbox_events
      WHERE aggregate_id = ${itemId}::uuid
      ORDER BY occurred_at`;
  }

  /** Gives the item one OPENING movement (the ledger's immutability rule is
   * about "has a movement", not about which one). */
  async function giveMovement(itemId: string): Promise<void> {
    await prisma.stockMovement.create({
      data: {
        itemId,
        type: 'OPENING',
        quantity: '10.000',
        unitCostBase: '0.000000',
        valueBase: '0.0000',
        balanceAfter: '10.000',
        avgCostAfter: '0.000000',
        sourceType: 'STOCK_ADJUSTMENT',
        sourceId: '0190f0aa-0000-7000-8000-00000000aaaa',
        idempotencyKey: `STOCK_ADJUSTMENT:opening:${itemId}:1`,
        businessDate: new Date('2026-01-01'),
      },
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

    storage = new FakeImageStorage();
    items = new ItemsRpcHandlers(
      new ItemsService({
        prisma,
        outbox: new OutboxService(),
        storage,
      }),
    );
    categories = new CategoriesRpcHandlers(new CategoriesService({ prisma, storage }));
    units = new UnitsRpcHandlers(new UnitsService(prisma));
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  it('creates a tank with its specs and publishes inventory.item.changed', async () => {
    const response = await items.handleCreate({
      actor: ACTOR,
      sku: 'TANK-1000-V-BLUE',
      type: 'FINISHED_GOOD',
      name: TANK_WATER_NAME,
      unitCode: 'PCS',
      imageKey: 'items/tank-1000.png',
      tankSpec: {
        capacityLiters: 1000,
        shape: 'VERTICAL_CYLINDER',
        color: 'Blue',
        layers: 2,
      },
    });

    expect(response.ok).toBe(true);
    if (!response.ok) return;
    expect(response.item.sku).toBe('TANK-1000-V-BLUE');
    expect(response.item.tankSpec?.capacityLiters).toBe(1000);
    expect(response.item.tankSpec?.shape).toBe('VERTICAL_CYLINDER');
    expect(response.item.tankSpec?.layers).toBe(2);
    expect(response.item.unitName.length).toBeGreaterThan(0);

    const rows = await outboxRows(response.item.itemId);
    expect(rows).toHaveLength(1);
    expect(rows[0].type).toBe('inventory.item.changed.v1');
    expect(rows[0].payload.changeType).toBe('CREATED');
  });

  it('refuses a FINISHED_GOOD without specs', async () => {
    await expect(
      items.handleCreate({
        actor: ACTOR,
        sku: 'TANK-WITHOUT-SPECS',
        type: 'FINISHED_GOOD',
        name: 'Tank without specs',
        unitCode: 'PCS',
        imageKey: 'items/tank-without-specs.png',
      }),
    ).rejects.toThrow();
  });

  it('derives allowNegative from the item type', async () => {
    const raw = await items.handleCreate({
      actor: ACTOR,
      sku: 'STEEL-SHEET',
      type: 'RAW_MATERIAL',
      name: 'Steel sheet',
      unitCode: 'KG',
      imageKey: 'items/steel-sheet.png',
    });
    expect(raw.ok).toBe(true);
    if (raw.ok) {
      expect(raw.item.allowNegative).toBe(true);
    }

    const traded = await items.handleCreate({
      actor: ACTOR,
      sku: 'HOSE-2M',
      type: 'TRADED_GOOD',
      name: 'Hose 2m',
      unitCode: 'PCS',
      imageKey: 'items/hose-2m.png',
    });
    expect(traded.ok).toBe(true);
    if (traded.ok) {
      expect(traded.item.allowNegative).toBe(false);
    }
  });

  it('finds an item by part of its Arabic name, and by SKU', async () => {
    const byName = await items.handleList({ search: TANK_NAME_PART });
    expect(byName.items.map((item) => item.sku)).toContain('TANK-1000-V-BLUE');

    const bySku = await items.handleList({ search: 'hose-2m' });
    expect(bySku.items.map((item) => item.sku)).toEqual(['HOSE-2M']);
  });

  it('filters the catalogue by type, capacity and color', async () => {
    const byFacets = await items.handleList({
      type: 'FINISHED_GOOD',
      capacityLiters: 1000,
      color: 'Blue',
    });
    // The seeded catalogue carries a 1000 L blue horizontal tank beside the
    // vertical one this suite creates; only the matching tanks come back.
    expect(byFacets.total).toBe(2);
    expect(byFacets.items.map((item) => item.sku)).toEqual(
      expect.arrayContaining(['TANK-1000-V-BLUE', 'TNK-H-1000-BLU']),
    );
    for (const item of byFacets.items) {
      expect(item.tankSpec?.capacityLiters).toBe(1000);
      expect(item.tankSpec?.color).toBe('Blue');
    }
  });

  it('refuses a SKU or unit change once the item has a movement', async () => {
    const created = await items.handleCreate({
      actor: ACTOR,
      sku: 'MOVE-ME',
      type: 'RAW_MATERIAL',
      name: 'Moved item',
      unitCode: 'KG',
      imageKey: 'items/move-me.png',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    await giveMovement(created.item.itemId);

    const skuChange = await items.handleUpdate({
      actor: ACTOR,
      itemId: created.item.itemId,
      sku: 'MOVE-ME-2',
    });
    expect(skuChange).toEqual({ ok: false, reason: 'sku_immutable' });

    const unitChange = await items.handleUpdate({
      actor: ACTOR,
      itemId: created.item.itemId,
      unitCode: 'TON',
    });
    expect(unitChange).toEqual({ ok: false, reason: 'unit_immutable' });

    // A harmless edit is still allowed and bumps the version.
    const renamed = await items.handleUpdate({
      actor: ACTOR,
      itemId: created.item.itemId,
      name: 'Moved item (renamed)',
    });
    expect(renamed.ok).toBe(true);
    if (renamed.ok) {
      expect(renamed.item.version).toBe(2);
    }
  });

  it('refuses a stale expectedVersion', async () => {
    const created = await items.handleCreate({
      actor: ACTOR,
      sku: 'VERSIONED',
      type: 'RAW_MATERIAL',
      name: 'Versioned item',
      unitCode: 'KG',
      imageKey: 'items/versioned.png',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const first = await items.handleUpdate({
      actor: ACTOR,
      itemId: created.item.itemId,
      expectedVersion: 1,
      name: 'Versioned item v2',
    });
    expect(first.ok).toBe(true);

    const stale = await items.handleUpdate({
      actor: ACTOR,
      itemId: created.item.itemId,
      expectedVersion: 1,
      name: 'Versioned item v3',
    });
    expect(stale).toEqual({ ok: false, reason: 'version_conflict' });
  });

  it('lets exactly one of two concurrent updates with the same expectedVersion through', async () => {
    const created = await items.handleCreate({
      actor: ACTOR,
      sku: 'RACE-VERSION',
      type: 'RAW_MATERIAL',
      name: 'Race version',
      unitCode: 'KG',
      imageKey: 'items/race-version.png',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    // Both read version 1 before either writes; the check must be decided
    // under the row lock, so the loser sees the winner's version 2.
    const [first, second] = await Promise.all([
      items.handleUpdate({
        actor: ACTOR,
        itemId: created.item.itemId,
        expectedVersion: 1,
        name: 'Race v2 from A',
      }),
      items.handleUpdate({
        actor: ACTOR,
        itemId: created.item.itemId,
        expectedVersion: 1,
        name: 'Race v2 from B',
      }),
    ]);

    const answers = [first, second];
    expect(answers.filter((answer) => answer.ok)).toHaveLength(1);
    expect(answers.filter((answer) => !answer.ok)).toEqual([
      { ok: false, reason: 'version_conflict' },
    ]);
    // The winner's UPDATED event committed exactly once, with its row.
    const rows = await outboxRows(created.item.itemId);
    expect(rows.filter((row) => row.payload.changeType === 'UPDATED')).toHaveLength(1);
  });

  it('archives instead of deleting, removes its stored image, answers "archived" on resolve, and is idempotent', async () => {
    const uploaded = await items.handleImageUpload({
      actor: ACTOR,
      contentType: 'image/png',
      dataBase64: TINY_PNG.toString('base64'),
    });
    expect(uploaded.ok).toBe(true);
    if (!uploaded.ok) return;
    const imageKey = uploaded.image.imageKey;
    expect(storage.objects.has(imageKey)).toBe(true);

    const created = await items.handleCreate({
      actor: ACTOR,
      sku: 'ARCHIVE-ME',
      type: 'TRADED_GOOD',
      name: 'Archived item',
      unitCode: 'PCS',
      imageKey,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const itemId = created.item.itemId;

    const archived = await items.handleArchive({ actor: ACTOR, itemId });
    expect(archived.ok).toBe(true);
    if (archived.ok) {
      expect(archived.item.isActive).toBe(false);
      expect(archived.item.imageKey).toBeNull();
      expect(archived.item.imageUrl).toBeNull();
    }
    // The stored object disappears with the catalogue picture, not just the key.
    expect(storage.objects.has(imageKey)).toBe(false);
    expect(storage.removed.filter((key) => key === imageKey)).toHaveLength(1);

    const resolved = await items.handleResolve({ itemId });
    expect(resolved).toEqual({ ok: false, reason: 'archived' });

    // Still there for the ledger, hidden from the catalogue.
    const listed = await items.handleList({});
    expect(listed.items.map((item) => item.sku)).not.toContain('ARCHIVE-ME');

    // A second archive is the same end state and publishes no second event
    // (nor a second storage delete).
    const again = await items.handleArchive({ actor: ACTOR, itemId });
    expect(again.ok).toBe(true);
    if (again.ok) {
      expect(again.item.imageKey).toBeNull();
      expect(again.item.imageUrl).toBeNull();
    }
    expect(storage.removed.filter((key) => key === imageKey)).toHaveLength(1);
    const rows = await outboxRows(itemId);
    expect(rows.filter((row) => row.payload.changeType === 'ARCHIVED')).toHaveLength(1);
  });

  it('answers not_found for an unknown item', async () => {
    const resolved = await items.handleResolve({
      itemId: '0190f0aa-0000-7000-8000-00000000dead',
    });
    expect(resolved).toEqual({ ok: false, reason: 'not_found' });
  });

  it('refuses to update a legacy item that has no image until one is supplied', async () => {
    const legacy = await prisma.item.create({
      data: {
        sku: 'LEGACY-NO-IMAGE',
        type: 'RAW_MATERIAL',
        name: 'Legacy item',
        unitCode: 'KG',
        allowNegative: true,
      },
    });

    const refused = await items.handleUpdate({
      actor: ACTOR,
      itemId: legacy.id,
      name: 'Legacy renamed',
    });
    expect(refused).toEqual({ ok: false, reason: 'image_required' });
    const unchanged = await prisma.item.findUnique({ where: { id: legacy.id } });
    expect(unchanged).toMatchObject({
      name: 'Legacy item',
      imageKey: null,
      version: 1,
    });
    expect(await outboxRows(legacy.id)).toHaveLength(0);

    const repaired = await items.handleUpdate({
      actor: ACTOR,
      itemId: legacy.id,
      name: 'Legacy with image',
      imageKey: 'items/legacy.png',
    });
    expect(repaired.ok).toBe(true);
    if (repaired.ok) {
      expect(repaired.item).toMatchObject({
        name: 'Legacy with image',
        imageKey: 'items/legacy.png',
        version: 2,
      });
    }

    const renamed = await items.handleUpdate({
      actor: ACTOR,
      itemId: legacy.id,
      name: 'Legacy renamed after repair',
    });
    expect(renamed.ok).toBe(true);
  });

  it('uploads, attaches and replaces item images, refusing to clear them', async () => {
    const uploaded = await items.handleImageUpload({
      actor: ACTOR,
      contentType: 'image/png',
      dataBase64: TINY_PNG.toString('base64'),
    });
    expect(uploaded.ok).toBe(true);
    if (!uploaded.ok) return;
    const firstKey = uploaded.image.imageKey;
    expect(firstKey).toMatch(/^items\/.+\.png$/);
    expect(uploaded.image.imageUrl).toBe(`https://media.test/${firstKey}`);
    expect(storage.objects.get(firstKey)?.contentType).toBe('image/png');
    expect(storage.objects.get(firstKey)?.body.equals(TINY_PNG)).toBe(true);

    // A payload whose bytes are not the declared image is refused before put.
    const invalid = await items.handleImageUpload({
      actor: ACTOR,
      contentType: 'image/png',
      dataBase64: Buffer.from('not an image').toString('base64'),
    });
    expect(invalid).toEqual({ ok: false, reason: 'invalid_body' });

    const created = await items.handleCreate({
      actor: ACTOR,
      sku: 'IMAGE-ITEM',
      type: 'TRADED_GOOD',
      name: 'Image item',
      unitCode: 'PCS',
      imageKey: firstKey,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const itemId = created.item.itemId;
    expect(created.item.imageKey).toBe(firstKey);
    expect(created.item.imageUrl).toBe(`https://media.test/${firstKey}`);

    const secondUpload = await items.handleImageUpload({
      actor: ACTOR,
      contentType: 'image/png',
      dataBase64: TINY_PNG.toString('base64'),
    });
    expect(secondUpload.ok).toBe(true);
    if (!secondUpload.ok) return;
    const secondKey = secondUpload.image.imageKey;

    const replaced = await items.handleUpdate({
      actor: ACTOR,
      itemId,
      imageKey: secondKey,
    });
    expect(replaced.ok).toBe(true);
    if (replaced.ok) {
      expect(replaced.item.imageKey).toBe(secondKey);
      expect(replaced.item.imageUrl).toBe(`https://media.test/${secondKey}`);
    }
    expect(storage.removed).toContain(firstKey);
    expect(storage.objects.has(firstKey)).toBe(false);
    expect(storage.objects.has(secondKey)).toBe(true);

    const bulk = await items.handleImages({
      itemIds: [itemId, '0190f0aa-0000-7000-8000-00000000dead'],
    });
    expect(bulk.images).toEqual([
      {
        itemId,
        imageKey: secondKey,
        imageUrl: `https://media.test/${secondKey}`,
      },
    ]);

    await expect(
      items.handleUpdate({
        actor: ACTOR,
        itemId,
        imageKey: null,
      }),
    ).rejects.toThrow(/imageKey/);
    expect(storage.removed).not.toContain(secondKey);
    expect(storage.objects.has(secondKey)).toBe(true);
    const afterReject = await items.handleImages({ itemIds: [itemId] });
    expect(afterReject.images).toEqual([
      {
        itemId,
        imageKey: secondKey,
        imageUrl: `https://media.test/${secondKey}`,
      },
    ]);
  });

  it('refuses uploads and returns a null imageUrl when storage is disabled', async () => {
    const withoutStorage = new ItemsRpcHandlers(
      new ItemsService({ prisma, outbox: new OutboxService() }),
    );
    const upload = await withoutStorage.handleImageUpload({
      actor: ACTOR,
      contentType: 'image/png',
      dataBase64: TINY_PNG.toString('base64'),
    });
    expect(upload).toEqual({ ok: false, reason: 'service_unavailable' });

    const created = await withoutStorage.handleCreate({
      actor: ACTOR,
      sku: 'NO-STORAGE',
      type: 'TRADED_GOOD',
      name: 'No storage item',
      unitCode: 'PCS',
      imageKey: 'items/kept.png',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.item.imageKey).toBe('items/kept.png');
    expect(created.item.imageUrl).toBeNull();
  });

  it('seeds the tank, raw material and workshop categories', async () => {
    const list = await categories.handleList({});
    expect(list.total).toBe(16);
    expect(list.categories.map((category) => category.nameEn)).toEqual(
      expect.arrayContaining([
        'Polyethylene resin',
        'Masterbatch',
        'Additives and stabilizers',
        'Tank fittings and parts',
        'Packaging materials',
        'Transport tanks',
        'Underground tanks',
        'Septic tanks',
        'Chemical tanks',
        'Fuel',
        'Trading goods',
      ]),
    );
    const horizontal = list.categories.find((category) => category.nameEn === 'Horizontal');
    expect(horizontal?.sizes).toEqual([200, 250, 300, 500, 550, 650, 700, 750, 1000]);
    expect(horizontal?.itemType).toBe('FINISHED_GOOD');
    expect(
      list.categories.find((category) => category.nameEn === 'Polyethylene resin')?.itemType,
    ).toBe('RAW_MATERIAL');
    expect(list.categories.find((category) => category.nameEn === 'Fuel')?.itemType).toBe(
      'CONSUMABLE',
    );
    expect(list.categories.find((category) => category.nameEn === 'Trading goods')?.itemType).toBe(
      'TRADED_GOOD',
    );
    const vertical = list.categories.find((category) => category.nameEn === 'Vertical');
    expect(vertical?.sizes).toEqual([500, 1000, 1500, 2000, 3000, 5000]);
    const cylindrical = list.categories.find(
      (category) => category.nameEn === 'Horizontal cylindrical',
    );
    expect(cylindrical?.sizes).toEqual([500, 1000, 2000]);
  });

  it('lists units with their kinds and item types, and creates and updates them', async () => {
    const listed = await units.handleList({});
    expect(listed.units.find((unit) => unit.code === 'KG')).toMatchObject({
      kind: 'WEIGHT',
      itemTypes: ['RAW_MATERIAL', 'CONSUMABLE', 'TRADED_GOOD'],
    });
    expect(listed.units.find((unit) => unit.code === 'L')?.itemTypes).toContain('FINISHED_GOOD');

    const created = await units.handleCreate({
      actor: ACTOR,
      code: 'bag',
      name: 'Bag',
      nameEn: 'Bag',
      kind: 'COUNT',
      itemTypes: ['RAW_MATERIAL', 'RAW_MATERIAL'],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.unit.code).toBe('BAG');
    expect(created.unit.itemTypes).toEqual(['RAW_MATERIAL']);

    const duplicate = await units.handleCreate({
      actor: ACTOR,
      code: 'bag',
      name: 'Bag',
      kind: 'COUNT',
    });
    expect(duplicate).toEqual({ ok: false, reason: 'duplicate_code' });

    const updated = await units.handleUpdate({
      actor: ACTOR,
      code: 'BAG',
      nameEn: null,
      kind: 'WEIGHT',
      itemTypes: [],
    });
    expect(updated.ok).toBe(true);
    if (updated.ok) {
      expect(updated.unit.nameEn).toBeNull();
      expect(updated.unit.kind).toBe('WEIGHT');
      expect(updated.unit.itemTypes).toEqual([]);
    }
    expect(await units.handleUpdate({ actor: ACTOR, code: 'NOPE', name: 'No' })).toEqual({
      ok: false,
      reason: 'not_found',
    });
  });

  it('creates, updates and lists categories with sizes and an image', async () => {
    const upload = await categories.handleImageUpload({
      actor: ACTOR,
      contentType: 'image/png',
      dataBase64: TINY_PNG.toString('base64'),
    });
    expect(upload.ok).toBe(true);
    if (!upload.ok) return;
    expect(upload.image.imageKey).toMatch(/^categories\//);
    expect(upload.image.imageUrl).toContain(upload.image.imageKey);

    const created = await categories.handleCreate({
      actor: ACTOR,
      name: 'Tanks',
      itemType: 'FINISHED_GOOD',
      sortOrder: 10,
      sizes: [1000, 500, 500],
      imageKey: upload.image.imageKey,
    });
    expect(created.ok).toBe(true);
    expect(created.category.itemType).toBe('FINISHED_GOOD');
    expect(created.category.sizes).toEqual([500, 1000]);
    expect(created.category.imageKey).toBe(upload.image.imageKey);
    expect(created.category.imageUrl).toContain(upload.image.imageKey);

    const updated = await categories.handleUpdate({
      actor: ACTOR,
      categoryId: created.category.categoryId,
      nameEn: 'Water tanks',
      itemType: 'RAW_MATERIAL',
      sizes: [2000, 1000],
      imageKey: null,
    });
    expect(updated.ok).toBe(true);
    if (updated.ok) {
      expect(updated.category.nameEn).toBe('Water tanks');
      expect(updated.category.itemType).toBe('RAW_MATERIAL');
      expect(updated.category.sizes).toEqual([1000, 2000]);
      expect(updated.category.imageKey).toBeNull();
      expect(updated.category.imageUrl).toBeNull();
    }
    expect(storage.removed).toContain(upload.image.imageKey);

    const list = await categories.handleList({});
    expect(list.total).toBe(17);
    const listed = list.categories.find(
      (category) => category.categoryId === created.category.categoryId,
    );
    expect(listed?.name).toBe('Tanks');
    expect(listed?.sizes).toEqual([1000, 2000]);
  });

  it('refuses a unit or category that is not set for the item type', async () => {
    const rawCategory = await categories.handleCreate({
      actor: ACTOR,
      name: 'Raw material only',
      itemType: 'RAW_MATERIAL',
    });
    expect(rawCategory.ok).toBe(true);
    if (!rawCategory.ok) return;

    const badUnit = await items.handleCreate({
      actor: ACTOR,
      sku: 'BAD-UNIT',
      type: 'FINISHED_GOOD',
      name: 'Bad unit',
      unitCode: 'KG',
      imageKey: 'items/bad-unit.png',
      tankSpec: { capacityLiters: 1000, shape: 'OTHER', color: 'Blue' },
    });
    expect(badUnit).toEqual({ ok: false, reason: 'unit_not_allowed' });

    const badCategory = await items.handleCreate({
      actor: ACTOR,
      sku: 'BAD-CATEGORY',
      type: 'FINISHED_GOOD',
      name: 'Bad category',
      unitCode: 'PCS',
      categoryId: rawCategory.category.categoryId,
      imageKey: 'items/bad-category.png',
      tankSpec: { capacityLiters: 1000, shape: 'OTHER', color: 'Blue' },
    });
    expect(badCategory).toEqual({ ok: false, reason: 'category_not_allowed' });

    const raw = await items.handleCreate({
      actor: ACTOR,
      sku: 'RAW-TYPED',
      type: 'RAW_MATERIAL',
      name: 'Typed raw material',
      unitCode: 'KG',
      categoryId: rawCategory.category.categoryId,
      imageKey: 'items/raw-typed.png',
    });
    expect(raw.ok).toBe(true);
    if (!raw.ok) return;
    const wrongUnit = await items.handleUpdate({
      actor: ACTOR,
      itemId: raw.item.itemId,
      unitCode: 'L',
    });
    expect(wrongUnit).toEqual({ ok: false, reason: 'unit_not_allowed' });
  });

  it('deletes an unreferenced category but refuses one items use', async () => {
    const unreferenced = await categories.handleCreate({
      actor: ACTOR,
      name: 'Unreferenced',
      sortOrder: 90,
    });
    expect(unreferenced.ok).toBe(true);
    const removed = await categories.handleDelete({
      actor: ACTOR,
      categoryId: unreferenced.category.categoryId,
    });
    expect(removed).toEqual({
      ok: true,
      categoryId: unreferenced.category.categoryId,
    });
    const missing = await categories.handleDelete({
      actor: ACTOR,
      categoryId: unreferenced.category.categoryId,
    });
    expect(missing).toEqual({ ok: false, reason: 'not_found' });

    const referenced = await categories.handleCreate({
      actor: ACTOR,
      name: 'Referenced',
      sortOrder: 91,
    });
    expect(referenced.ok).toBe(true);
    const item = await items.handleCreate({
      actor: ACTOR,
      sku: 'CATEGORY-REF',
      type: 'TRADED_GOOD',
      name: 'Category referenced item',
      unitCode: 'PCS',
      categoryId: referenced.category.categoryId,
      imageKey: 'items/category-ref.png',
    });
    expect(item.ok).toBe(true);
    const refused = await categories.handleDelete({
      actor: ACTOR,
      categoryId: referenced.category.categoryId,
    });
    expect(refused).toEqual({ ok: false, reason: 'category_in_use' });
  });
});
