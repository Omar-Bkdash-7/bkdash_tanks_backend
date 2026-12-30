// Bootstrap seed for the inventory service (docs/tasks/m2.md M2.1, M2.2):
// the measurement units everything else is based on, the item categories a
// plastic water-tank factory works with, and a starter catalogue of the raw
// materials and consumables it buys.
//
// Plain ESM over the `pg` driver, the same shape as the auth seed (M1.1): the
// seed must run anywhere the service runs — dev shell, container entry, CI —
// without a TypeScript build or a TS runner, and the generated Prisma client
// is TypeScript a bare `node` cannot import (ADR-002).
//
// Idempotent by construction: units use `ON CONFLICT (code) DO NOTHING`,
// categories are skipped when a row with the same Arabic or English name
// already exists (the category table has no unique key), and items use
// `ON CONFLICT (sku) DO NOTHING`. A second run never rewrites names an
// operator may have edited.
//
// Where the reference data comes from:
//   - Tanks are rotationally moulded from polyethylene powder; PE is about
//     84% of all rotomoulding resin (Association of Rotational Molders design
//     guide; LyondellBasell rotomoulding guide).
//   - Water-tank resin is rotomoulding grade, stabilized with antioxidants.
//     IS 12701:1996 (rotational moulded polyethylene water storage tanks)
//     puts resin density at 932–943 kg/m3, MFR 2.0–6.0 g/10 min, and carbon
//     black at 2.0–3.0% for outdoor tanks. Syrian standard 2454:2001 is the
//     local reference used by Syrian tank makers.
//   - Product shapes offered by tank makers: vertical, horizontal
//     (rectangular/prismatic) and horizontal cylindrical tanks, plus
//     transport, underground, septic and chemical tanks.
//   - Tank fittings and accessories are PVC, polypropylene or stainless-steel
//     fittings, threaded inserts, and EPDM / XLPE-foam gaskets.
//
// Usage (the repo loop injects DATABASE_URL from INVENTORY_DATABASE_URL):
//   npm run db:seed -- inventory

import { randomUUID } from 'node:crypto';
import pg from 'pg';

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error('seed: DATABASE_URL is required — run via `npm run db:seed -- inventory`');
  process.exit(1);
}

// `units.kind` is the UnitKind enum of docs/design/05-inventory.md. The names
// are the display names the UI shows (Arabic, with the English column filled
// for exports and the operator's own reference). They are written as Unicode
// escapes so every source file of this repository stays ASCII: the bytes are
// the same Arabic text, the file carries no non-Latin letters.
const UNITS = [
  {
    code: 'KG',
    name: '\u0643\u064a\u0644\u0648\u063a\u0631\u0627\u0645',
    nameEn: 'Kilogram',
    kind: 'WEIGHT',
    itemTypes: ['RAW_MATERIAL', 'CONSUMABLE', 'TRADED_GOOD'],
  },
  {
    code: 'TON',
    name: '\u0637\u0646',
    nameEn: 'Ton',
    kind: 'WEIGHT',
    itemTypes: ['RAW_MATERIAL', 'TRADED_GOOD'],
  },
  {
    code: 'L',
    name: '\u0644\u062a\u0631',
    nameEn: 'Litre',
    kind: 'VOLUME',
    itemTypes: ['FINISHED_GOOD', 'CONSUMABLE', 'TRADED_GOOD'],
  },
  {
    code: 'PCS',
    name: '\u0642\u0637\u0639\u0629',
    nameEn: 'Piece',
    kind: 'COUNT',
    itemTypes: ['RAW_MATERIAL', 'CONSUMABLE', 'FINISHED_GOOD', 'TRADED_GOOD'],
  },
];

const ITEM_TYPES = new Set(['RAW_MATERIAL', 'CONSUMABLE', 'FINISHED_GOOD', 'TRADED_GOOD']);

// Item categories. The first three tank shapes are the defaults of the
// `category_sizes` migration; listing them here too keeps the seed complete
// for a database whose migration ran before this list grew, and the name
// check below skips them instead of creating a duplicate.
const CATEGORIES = [
  // Finished products: plastic water tanks.
  {
    name: '\u0623\u0641\u0642\u064a\u0629',
    nameEn: 'Horizontal',
    itemType: 'FINISHED_GOOD',
    sortOrder: 10,
    sizes: [200, 250, 300, 500, 550, 650, 700, 750, 1000],
  },
  {
    name: '\u0639\u0645\u0648\u062f\u064a\u0629',
    nameEn: 'Vertical',
    itemType: 'FINISHED_GOOD',
    sortOrder: 20,
    sizes: [500, 1000, 1500, 2000, 3000, 5000],
  },
  {
    name: '\u0623\u0641\u0642\u064a\u0629 \u0623\u0633\u0637\u0648\u0627\u0646\u064a\u0629',
    nameEn: 'Horizontal cylindrical',
    itemType: 'FINISHED_GOOD',
    sortOrder: 30,
    sizes: [500, 1000, 2000],
  },
  {
    name: '\u062e\u0632\u0627\u0646\u0627\u062a \u0627\u0644\u0646\u0642\u0644',
    nameEn: 'Transport tanks',
    itemType: 'FINISHED_GOOD',
    sortOrder: 40,
    sizes: [],
  },
  {
    name: '\u062e\u0632\u0627\u0646\u0627\u062a \u0627\u0644\u062f\u0641\u0646',
    nameEn: 'Underground tanks',
    itemType: 'FINISHED_GOOD',
    sortOrder: 50,
    sizes: [],
  },
  {
    name: '\u062e\u0632\u0627\u0646\u0627\u062a \u0627\u0644\u0635\u0631\u0641 \u0627\u0644\u0635\u062d\u064a',
    nameEn: 'Septic tanks',
    itemType: 'FINISHED_GOOD',
    sortOrder: 60,
    sizes: [],
  },
  {
    name: '\u062e\u0632\u0627\u0646\u0627\u062a \u0643\u064a\u0645\u064a\u0627\u0626\u064a\u0629',
    nameEn: 'Chemical tanks',
    itemType: 'FINISHED_GOOD',
    sortOrder: 70,
    sizes: [],
  },

  // Raw materials.
  {
    name: '\u0628\u0648\u0644\u064a\u0645\u0631 \u0628\u0648\u0644\u064a \u0625\u064a\u062b\u064a\u0644\u064a\u0646',
    nameEn: 'Polyethylene resin',
    itemType: 'RAW_MATERIAL',
    sortOrder: 110,
    sizes: [],
  },
  {
    name: '\u0645\u0627\u0633\u062a\u0631 \u0628\u0627\u062a\u0634',
    nameEn: 'Masterbatch',
    itemType: 'RAW_MATERIAL',
    sortOrder: 120,
    sizes: [],
  },
  {
    name: '\u0625\u0636\u0627\u0641\u0627\u062a \u0648\u0645\u062b\u0628\u062a\u0627\u062a',
    nameEn: 'Additives and stabilizers',
    itemType: 'RAW_MATERIAL',
    sortOrder: 130,
    sizes: [],
  },
  {
    name: '\u0642\u0637\u0639 \u0648\u062a\u062c\u0647\u064a\u0632\u0627\u062a \u0627\u0644\u062e\u0632\u0627\u0646',
    nameEn: 'Tank fittings and parts',
    itemType: 'RAW_MATERIAL',
    sortOrder: 140,
    sizes: [],
  },
  {
    name: '\u0645\u0648\u0627\u062f \u062a\u063a\u0644\u064a\u0641',
    nameEn: 'Packaging materials',
    itemType: 'CONSUMABLE',
    sortOrder: 150,
    sizes: [],
  },

  // Consumables of the workshop and the generator.
  {
    name: '\u0648\u0642\u0648\u062f',
    nameEn: 'Fuel',
    itemType: 'CONSUMABLE',
    sortOrder: 210,
    sizes: [],
  },
  {
    name: '\u0632\u064a\u0648\u062a \u0648\u0634\u062d\u0648\u0645',
    nameEn: 'Oils and lubricants',
    itemType: 'CONSUMABLE',
    sortOrder: 220,
    sizes: [],
  },
  {
    name: '\u0642\u0637\u0639 \u063a\u064a\u0627\u0631',
    nameEn: 'Spare parts',
    itemType: 'CONSUMABLE',
    sortOrder: 230,
    sizes: [],
  },

  // Trading goods: bought and sold as they are.
  {
    name: '\u0628\u0636\u0627\u0626\u0639 \u0645\u062a\u0627\u062c\u0631\u0629',
    nameEn: 'Trading goods',
    itemType: 'TRADED_GOOD',
    sortOrder: 310,
    sizes: [],
  },
];

// Starter catalogue: the real inputs of rotational moulding. No prices,
// quantities or opening balances are invented here; those are business facts
// the operator enters through the platform.
const ITEMS = [
  {
    sku: 'RM-PE-LLDPE',
    type: 'RAW_MATERIAL',
    name: '\u0628\u0648\u0644\u064a \u0625\u064a\u062b\u064a\u0644\u064a\u0646 \u062e\u0637\u064a \u0645\u0646\u062e\u0641\u0636 \u0627\u0644\u0643\u062b\u0627\u0641\u0629 (\u0645\u0633\u062d\u0648\u0642 \u0631\u0648\u062a\u0648\u0645\u0648\u0644\u062f\u064a\u0646\u063a)',
    nameEn: 'LLDPE rotomoulding powder',
    unit: 'KG',
    category: 'Polyethylene resin',
    groupCode: 'PE',
    description:
      'Rotomoulding-grade linear low-density polyethylene powder, UV stabilized. ' +
      'IS 12701:1996 resin density 932-943 kg/m3, MFR 2.0-6.0 g/10 min.',
  },
  {
    sku: 'RM-PE-HDPE',
    type: 'RAW_MATERIAL',
    name: '\u0628\u0648\u0644\u064a \u0625\u064a\u062b\u064a\u0644\u064a\u0646 \u0639\u0627\u0644\u064a \u0627\u0644\u0643\u062b\u0627\u0641\u0629 (\u0645\u0633\u062d\u0648\u0642 \u0631\u0648\u062a\u0648\u0645\u0648\u0644\u062f\u064a\u0646\u063a)',
    nameEn: 'HDPE rotomoulding powder',
    unit: 'KG',
    category: 'Polyethylene resin',
    groupCode: 'PE',
    description:
      'Rotomoulding-grade high-density polyethylene powder, UV stabilized, for ' +
      'stiffer tank walls and larger capacities.',
  },
  {
    sku: 'RM-MB-CARBON',
    type: 'RAW_MATERIAL',
    name: '\u0645\u0627\u0633\u062a\u0631 \u0628\u0627\u062a\u0634 \u0643\u0631\u0628\u0648\u0646 \u0623\u0633\u0648\u062f',
    nameEn: 'Carbon black masterbatch',
    unit: 'KG',
    category: 'Masterbatch',
    groupCode: 'MB',
    description:
      'UV-stabilizing carbon black masterbatch for outdoor tanks. ' +
      'IS 12701:1996 requires 2.0-3.0% carbon black in the finished compound.',
  },
  {
    sku: 'RM-MB-UV',
    type: 'RAW_MATERIAL',
    name: '\u0645\u0627\u0633\u062a\u0631 \u0628\u0627\u062a\u0634 \u0645\u062b\u0628\u062a \u0644\u0644\u0623\u0634\u0639\u0629 \u0641\u0648\u0642 \u0627\u0644\u0628\u0646\u0641\u0633\u062c\u064a\u0629',
    nameEn: 'UV stabilizer masterbatch',
    unit: 'KG',
    category: 'Masterbatch',
    groupCode: 'MB',
    description: 'UV stabilizer and antioxidant masterbatch for polyethylene tanks.',
  },
  {
    sku: 'RM-MB-COLOR',
    type: 'RAW_MATERIAL',
    name: '\u0645\u0627\u0633\u062a\u0631 \u0628\u0627\u062a\u0634 \u0645\u0644\u0648\u0646',
    nameEn: 'Colour masterbatch',
    unit: 'KG',
    category: 'Masterbatch',
    groupCode: 'MB',
    description: 'Pigment masterbatch for the outer tank layer.',
  },
  {
    sku: 'RM-INSERT-BRASS-12',
    type: 'RAW_MATERIAL',
    name: '\u0642\u0627\u0628\u0633 \u0646\u062d\u0627\u0633\u064a \u0645\u0644\u0648\u0644\u0628 1/2 \u0625\u0646\u0634',
    nameEn: 'Brass threaded insert 1/2 inch',
    unit: 'PCS',
    category: 'Tank fittings and parts',
    groupCode: 'FITTINGS',
    description: 'Brass threaded insert moulded into the tank wall for inlet and outlet fittings.',
  },
  {
    sku: 'RM-LID-THREADED',
    type: 'RAW_MATERIAL',
    name: '\u063a\u0637\u0627\u0621 \u062e\u0632\u0627\u0646 \u0645\u0644\u0648\u0644\u0628',
    nameEn: 'Threaded tank lid',
    unit: 'PCS',
    category: 'Tank fittings and parts',
    groupCode: 'FITTINGS',
    description: 'Threaded plastic inspection lid for closing the tank fill opening.',
  },
  {
    sku: 'RM-GASKET-EPDM',
    type: 'RAW_MATERIAL',
    name: '\u062d\u0644\u0642\u0629 \u0625\u062d\u0643\u0627\u0645 EPDM',
    nameEn: 'EPDM gasket',
    unit: 'PCS',
    category: 'Tank fittings and parts',
    groupCode: 'FITTINGS',
    description: 'EPDM rubber gasket for sealing tank outlets and fittings.',
  },
  {
    sku: 'CN-FILM-PE',
    type: 'CONSUMABLE',
    name: '\u0641\u064a\u0644\u0645 \u062a\u063a\u0644\u064a\u0641 \u0628\u0648\u0644\u064a \u0625\u064a\u062b\u064a\u0644\u064a\u0646',
    nameEn: 'Polyethylene stretch film',
    unit: 'KG',
    category: 'Packaging materials',
    groupCode: 'PACK',
    description: 'Stretch film for wrapping finished tanks and parts before delivery.',
  },
  {
    sku: 'CN-DIESEL',
    type: 'CONSUMABLE',
    name: '\u062f\u064a\u0632\u0644',
    nameEn: 'Diesel fuel',
    unit: 'L',
    category: 'Fuel',
    groupCode: 'FUEL',
    description: 'Diesel fuel for the generator and the factory vehicles.',
  },
  {
    sku: 'CN-OIL-HYD',
    type: 'CONSUMABLE',
    name: '\u0632\u064a\u062a \u0647\u064a\u062f\u0631\u0648\u0644\u064a\u0643\u064a',
    nameEn: 'Hydraulic oil',
    unit: 'L',
    category: 'Oils and lubricants',
    groupCode: 'LUBE',
    description: 'Hydraulic oil for machinery and equipment.',
  },
];

const KINDS = new Set(['WEIGHT', 'VOLUME', 'COUNT', 'LENGTH']);
for (const unit of UNITS) {
  // Guard the seed against a typo that the database would reject late.
  if (!KINDS.has(unit.kind)) {
    console.error(`seed: unit ${unit.code} has an unknown kind ${unit.kind}`);
    process.exit(1);
  }
  if (unit.code.length > 10 || unit.name.length > 40) {
    console.error(`seed: unit ${unit.code} exceeds the column widths`);
    process.exit(1);
  }
  for (const type of unit.itemTypes) {
    if (!ITEM_TYPES.has(type)) {
      console.error(`seed: unit ${unit.code} has an unknown item type ${type}`);
      process.exit(1);
    }
  }
}

for (const category of CATEGORIES) {
  if (!category.name || category.name.length > 80 || category.nameEn.length > 80) {
    console.error(`seed: category ${category.nameEn} exceeds the column widths`);
    process.exit(1);
  }
  if (!ITEM_TYPES.has(category.itemType)) {
    console.error(
      `seed: category ${category.nameEn} has an unknown item type ${category.itemType}`,
    );
    process.exit(1);
  }
  if (category.sizes.some((size) => !Number.isInteger(size) || size <= 0)) {
    console.error(`seed: category ${category.nameEn} has an invalid size`);
    process.exit(1);
  }
}

for (const item of ITEMS) {
  if (!ITEM_TYPES.has(item.type)) {
    console.error(`seed: item ${item.sku} has an unknown type ${item.type}`);
    process.exit(1);
  }
  if (item.sku.length > 40 || item.name.length > 160 || item.nameEn.length > 160) {
    console.error(`seed: item ${item.sku} exceeds the column widths`);
    process.exit(1);
  }
}

// RFC 9562 UUIDv7, the same helper as the sales seed.
function uuidV7() {
  const hex = randomUUID().replaceAll('-', '');
  const timestamp = Date.now().toString(16).padStart(12, '0').slice(-12);
  return (
    `${timestamp.slice(0, 8)}-${timestamp.slice(8, 12)}` +
    `-7${hex.slice(13, 16)}` +
    `-${((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}` +
    `-${hex.slice(20, 32)}`
  );
}

const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
try {
  let created = 0;
  for (const unit of UNITS) {
    const result = await pool.query(
      `INSERT INTO units (code, name, name_en, kind, item_types)
       VALUES ($1, $2, $3, $4::"UnitKind", $5::"ItemType"[])
       ON CONFLICT (code) DO NOTHING
       RETURNING code`,
      [unit.code, unit.name, unit.nameEn, unit.kind, unit.itemTypes],
    );
    created += result.rows.length;
  }

  const total = await pool.query('SELECT count(*)::int AS n FROM units');
  const existing = total.rows[0].n;
  if (created === 0) {
    console.log(`seed: units already present (${existing} rows) — left untouched`);
  } else {
    console.log(
      `seed: ${created} unit(s) created (${UNITS.map((u) => u.code).join(', ')}); ${existing} in total`,
    );
  }

  let categoriesCreated = 0;
  for (const category of CATEGORIES) {
    const found = await pool.query(
      `SELECT 1 FROM item_categories
       WHERE name = $1 OR (name_en IS NOT NULL AND lower(name_en) = lower($2))
       LIMIT 1`,
      [category.name, category.nameEn],
    );
    if (found.rows.length > 0) continue;
    const result = await pool.query(
      `INSERT INTO item_categories
         (id, name, name_en, item_type, sort_order, is_active, sizes, created_at, updated_at)
       VALUES ($1, $2, $3, $6::"ItemType", $4, true, $5::int[], now(), now())
       RETURNING id`,
      [
        uuidV7(),
        category.name,
        category.nameEn,
        category.sortOrder,
        category.sizes,
        category.itemType,
      ],
    );
    categoriesCreated += result.rows.length;
  }

  const categoryRows = await pool.query(`SELECT id, name, name_en FROM item_categories`);
  const categoryByName = new Map();
  for (const row of categoryRows.rows) {
    categoryByName.set(row.name, row.id);
    if (row.name_en) categoryByName.set(`en:${row.name_en.toLowerCase()}`, row.id);
  }
  console.log(
    `seed: ${categoriesCreated} categor${categoriesCreated === 1 ? 'y' : 'ies'} created; ` +
      `${categoryRows.rowCount} in total`,
  );

  let itemsCreated = 0;
  for (const item of ITEMS) {
    const categoryId = categoryByName.get(`en:${item.category.toLowerCase()}`);
    if (!categoryId) {
      console.error(`seed: category ${item.category} is missing after the insert`);
      process.exit(1);
    }
    const result = await pool.query(
      `INSERT INTO items
         (id, sku, type, name, name_en, description, category_id, unit_code,
          group_code, allow_negative, is_active, version, created_at, updated_at)
       VALUES ($1, $2, $3::"ItemType", $4, $5, $6, $7, $8, $9, $10, true, 1, now(), now())
       ON CONFLICT (sku) DO NOTHING
       RETURNING sku`,
      [
        uuidV7(),
        item.sku,
        item.type,
        item.name,
        item.nameEn,
        item.description,
        categoryId,
        item.unit,
        item.groupCode,
        item.type === 'RAW_MATERIAL' || item.type === 'CONSUMABLE',
      ],
    );
    itemsCreated += result.rows.length;
  }

  const itemRows = await pool.query('SELECT count(*)::int AS n FROM items');
  console.log(`seed: ${itemsCreated} item(s) created; ${itemRows.rows[0].n} in total`);
} catch (error) {
  console.error(`seed: failed — ${error.message}`);
  process.exit(1);
} finally {
  await pool.end();
}
