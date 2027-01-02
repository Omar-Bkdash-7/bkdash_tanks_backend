// Bootstrap seed for the inventory service (docs/tasks/m2.md M2.1, M2.2):
// the measurement units everything else is based on, the item categories a
// plastic water-tank factory works with, and a realistic starter catalogue:
// finished rotomoulded tanks with their tank specs, the raw materials and
// fittings they consume, packaging, fuel and lubricants, spare parts and a
// small set of trading goods.
//
// Plain ESM over the `pg` driver, the same shape as the auth seed (M1.1): the
// seed must run anywhere the service runs - dev shell, container entry, CI -
// without a TypeScript build or a TS runner, and the generated Prisma client
// is TypeScript a bare `node` cannot import (ADR-002).
//
// Idempotent by construction: units use `ON CONFLICT (code) DO NOTHING`,
// categories are skipped when a row with the same Arabic or English name
// already exists (the category table has no unique key), and items use
// `ON CONFLICT (sku) DO NOTHING` except that a missing image key on an active
// seeded item is repaired. A second run never rewrites names, descriptions or
// categories an operator may have edited.
//
// Images: the ten tank and IBC product images under ./seed-images are original
// project-generated assets; the material, parts and consumable photos come
// from Wikimedia Commons under their listed licenses (see
// ./seed-images/ATTRIBUTION.md for sources and terms). When
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are present the seed uploads
// every referenced image to the private Supabase Storage bucket through its
// service-role REST API, under stable keys `seed/images/<file>`, before it
// writes the rows. Set SEED_UPLOAD_IMAGES=0 to skip the upload, or
// SEED_UPLOAD_IMAGES=1 (or pass --upload-images) to require it. Tests
// (NODE_ENV=test or VITEST) always skip uploads without touching the network.
// The seed never writes images to MinIO.
//
// Where the reference data comes from:
//   - Tanks are rotationally moulded from polyethylene powder; PE is about
//     84% of all rotomoulding resin (Association of Rotational Molders design
//     guide; LyondellBasell rotomoulding guide).
//   - Water-tank resin is rotomoulding grade, stabilized with antioxidants.
//     IS 12701:1996 (rotational moulded polyethylene water storage tanks)
//     puts resin density at 932-943 kg/m3, MFR 2.0-6.0 g/10 min, and carbon
//     black at 2.0-3.0% for outdoor tanks. Syrian standard 2454:2001 is the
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
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error('seed: DATABASE_URL is required - run via `npm run db:seed -- inventory`');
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
// check below skips them instead of creating a duplicate. Each category
// carries a representative picture from ./seed-images.
const CATEGORIES = [
  {
    name: '\u0623\u0641\u0642\u064a\u0629',
    nameEn: 'Horizontal',
    itemType: 'FINISHED_GOOD',
    sortOrder: 10,
    sizes: [200, 250, 300, 500, 550, 650, 700, 750, 1000],
    image: 'tank-blue-rectangular-1.jpg',
  },
  {
    name: '\u0639\u0645\u0648\u062f\u064a\u0629',
    nameEn: 'Vertical',
    itemType: 'FINISHED_GOOD',
    sortOrder: 20,
    sizes: [500, 1000, 1500, 2000, 3000, 5000],
    image: 'tank-teal-vertical-yard.jpg',
  },
  {
    name: '\u0623\u0641\u0642\u064a\u0629 \u0623\u0633\u0637\u0648\u0627\u0646\u064a\u0629',
    nameEn: 'Horizontal cylindrical',
    itemType: 'FINISHED_GOOD',
    sortOrder: 30,
    sizes: [500, 1000, 2000],
    image: 'tank-white-horizontal-cylindrical.jpg',
  },
  {
    name: '\u062e\u0632\u0627\u0646\u0627\u062a \u0627\u0644\u0646\u0642\u0644',
    nameEn: 'Transport tanks',
    itemType: 'FINISHED_GOOD',
    sortOrder: 40,
    sizes: [],
    image: 'tank-transport-truck.jpg',
  },
  {
    name: '\u062e\u0632\u0627\u0646\u0627\u062a \u0627\u0644\u062f\u0641\u0646',
    nameEn: 'Underground tanks',
    itemType: 'FINISHED_GOOD',
    sortOrder: 50,
    sizes: [],
    image: 'tank-underground.jpg',
  },
  {
    name: '\u062e\u0632\u0627\u0646\u0627\u062a \u0627\u0644\u0635\u0631\u0641 \u0627\u0644\u0635\u062d\u064a',
    nameEn: 'Septic tanks',
    itemType: 'FINISHED_GOOD',
    sortOrder: 60,
    sizes: [],
    image: 'septic-tank.jpg',
  },
  {
    name: '\u062e\u0632\u0627\u0646\u0627\u062a \u0643\u064a\u0645\u064a\u0627\u0626\u064a\u0629',
    nameEn: 'Chemical tanks',
    itemType: 'FINISHED_GOOD',
    sortOrder: 70,
    sizes: [],
    image: 'ibc-chemical-tank.jpg',
  },
  {
    name: '\u0628\u0648\u0644\u064a\u0645\u0631 \u0628\u0648\u0644\u064a \u0625\u064a\u062b\u064a\u0644\u064a\u0646',
    nameEn: 'Polyethylene resin',
    itemType: 'RAW_MATERIAL',
    sortOrder: 110,
    sizes: [],
    image: 'polyethylene-pellets.jpg',
  },
  {
    name: '\u0645\u0627\u0633\u062a\u0631 \u0628\u0627\u062a\u0634',
    nameEn: 'Masterbatch',
    itemType: 'RAW_MATERIAL',
    sortOrder: 120,
    sizes: [],
    image: 'masterbatch-pellets.jpg',
  },
  {
    name: '\u0625\u0636\u0627\u0641\u0627\u062a \u0648\u0645\u062b\u0628\u062a\u0627\u062a',
    nameEn: 'Additives and stabilizers',
    itemType: 'RAW_MATERIAL',
    sortOrder: 130,
    sizes: [],
    image: 'carbon-black.jpg',
  },
  {
    name: '\u0642\u0637\u0639 \u0648\u062a\u062c\u0647\u064a\u0632\u0627\u062a \u0627\u0644\u062e\u0632\u0627\u0646',
    nameEn: 'Tank fittings and parts',
    itemType: 'RAW_MATERIAL',
    sortOrder: 140,
    sizes: [],
    image: 'tank-fittings-gaskets.jpg',
  },
  {
    name: '\u0645\u0648\u0627\u062f \u062a\u063a\u0644\u064a\u0641',
    nameEn: 'Packaging materials',
    itemType: 'CONSUMABLE',
    sortOrder: 150,
    sizes: [],
    image: 'stretch-wrap-pallet.jpg',
  },
  {
    name: '\u0648\u0642\u0648\u062f',
    nameEn: 'Fuel',
    itemType: 'CONSUMABLE',
    sortOrder: 210,
    sizes: [],
    image: 'diesel-tank.jpg',
  },
  {
    name: '\u0632\u064a\u0648\u062a \u0648\u0634\u062d\u0648\u0645',
    nameEn: 'Oils and lubricants',
    itemType: 'CONSUMABLE',
    sortOrder: 220,
    sizes: [],
    image: 'oil-pouring.jpg',
  },
  {
    name: '\u0642\u0637\u0639 \u063a\u064a\u0627\u0631',
    nameEn: 'Spare parts',
    itemType: 'CONSUMABLE',
    sortOrder: 230,
    sizes: [],
    image: 'ball-bearing.jpg',
  },
  {
    name: '\u0628\u0636\u0627\u0626\u0639 \u0645\u062a\u0627\u062c\u0631\u0629',
    nameEn: 'Trading goods',
    itemType: 'TRADED_GOOD',
    sortOrder: 310,
    sizes: [],
    image: 'ibc-totes-yard.jpg',
  },
];

// Realistic starter catalogue. No prices, quantities or opening balances are
// invented here; those are business facts the operator enters through the
// platform. Every item references one image file under ./seed-images.
const ITEMS = [
  {
    sku: 'TNK-H-500-BLU',
    type: 'FINISHED_GOOD',
    name: '\u062e\u0632\u0627\u0646 \u0645\u064a\u0627\u0647 \u0623\u0641\u0642\u064a 500 \u0644\u062a\u0631 \u0623\u0632\u0631\u0642',
    nameEn: 'Horizontal water tank 500 L blue',
    unit: 'PCS',
    category: 'Horizontal',
    groupCode: 'TANK-H',
    image: 'tank-blue-rectangular-1.jpg',
    description: 'Two-layer blue HDPE horizontal water tank, 500 litres, with threaded inlet, outlet and inspection lid.',
    tankSpec: { capacityLiters: 500, shape: 'RECTANGULAR', color: 'Blue', layers: 2, heightMm: 700, lengthMm: 1350, widthMm: 900, weightKg: '30.00', warrantyMonths: 60 },
  },
  {
    sku: 'TNK-H-1000-BLU',
    type: 'FINISHED_GOOD',
    name: '\u062e\u0632\u0627\u0646 \u0645\u064a\u0627\u0647 \u0623\u0641\u0642\u064a 1000 \u0644\u062a\u0631 \u0623\u0632\u0631\u0642',
    nameEn: 'Horizontal water tank 1000 L blue',
    unit: 'PCS',
    category: 'Horizontal',
    groupCode: 'TANK-H',
    image: 'tank-blue-rectangular-2.jpg',
    description: 'Two-layer blue HDPE horizontal water tank, 1000 litres, ribbed body for low-clearance installations.',
    tankSpec: { capacityLiters: 1000, shape: 'RECTANGULAR', color: 'Blue', layers: 2, heightMm: 850, lengthMm: 1800, widthMm: 1100, weightKg: '55.00', warrantyMonths: 60 },
  },
  {
    sku: 'TNK-V-1000-BLK',
    type: 'FINISHED_GOOD',
    name: '\u062e\u0632\u0627\u0646 \u0645\u064a\u0627\u0647 \u0639\u0645\u0648\u062f\u064a 1000 \u0644\u062a\u0631 \u0623\u0633\u0648\u062f',
    nameEn: 'Vertical water tank 1000 L black',
    unit: 'PCS',
    category: 'Vertical',
    groupCode: 'TANK-V',
    image: 'tank-black-vertical.jpg',
    description: 'UV-stabilized black polyethylene vertical water tank, 1000 litres, for rooftop or ground installation.',
    tankSpec: { capacityLiters: 1000, shape: 'VERTICAL_CYLINDER', color: 'Black', layers: 2, heightMm: 1400, diameterMm: 1100, weightKg: '38.00', warrantyMonths: 60 },
  },
  {
    sku: 'TNK-V-2000-BLU',
    type: 'FINISHED_GOOD',
    name: '\u062e\u0632\u0627\u0646 \u0645\u064a\u0627\u0647 \u0639\u0645\u0648\u062f\u064a 2000 \u0644\u062a\u0631 \u0623\u0632\u0631\u0642',
    nameEn: 'Vertical water tank 2000 L blue',
    unit: 'PCS',
    category: 'Vertical',
    groupCode: 'TANK-V',
    image: 'tank-teal-vertical-yard.jpg',
    description: 'Three-layer blue vertical cylindrical water tank, 2000 litres, with reinforced ribs and molded lid.',
    tankSpec: { capacityLiters: 2000, shape: 'VERTICAL_CYLINDER', color: 'Blue', layers: 3, heightMm: 1750, diameterMm: 1350, weightKg: '68.00', warrantyMonths: 72 },
  },
  {
    sku: 'TNK-V-5000-BLU',
    type: 'FINISHED_GOOD',
    name: '\u062e\u0632\u0627\u0646 \u0645\u064a\u0627\u0647 \u0639\u0645\u0648\u062f\u064a 5000 \u0644\u062a\u0631 \u0623\u0632\u0631\u0642',
    nameEn: 'Vertical water tank 5000 L blue',
    unit: 'PCS',
    category: 'Vertical',
    groupCode: 'TANK-V',
    image: 'tank-teal-vertical-2.jpg',
    description: 'Large three-layer blue vertical cylindrical water tank, 5000 litres, for farms and apartment buildings.',
    tankSpec: { capacityLiters: 5000, shape: 'VERTICAL_CYLINDER', color: 'Blue', layers: 3, heightMm: 2350, diameterMm: 1800, weightKg: '155.00', warrantyMonths: 84 },
  },
  {
    sku: 'TNK-HC-5000-WHT',
    type: 'FINISHED_GOOD',
    name: '\u062e\u0632\u0627\u0646 \u0645\u064a\u0627\u0647 \u0623\u0641\u0642\u064a \u0623\u0633\u0637\u0648\u0627\u0646\u064a 5000 \u0644\u062a\u0631 \u0623\u0628\u064a\u0636',
    nameEn: 'Horizontal cylindrical water tank 5000 L white',
    unit: 'PCS',
    category: 'Horizontal cylindrical',
    groupCode: 'TANK-HC',
    image: 'tank-white-horizontal-cylindrical.jpg',
    description: 'White three-layer horizontal cylindrical water tank, 5000 litres, with saddle supports for trucks and trailers.',
    tankSpec: { capacityLiters: 5000, shape: 'HORIZONTAL_CYLINDER', color: 'White', layers: 3, diameterMm: 1450, lengthMm: 4200, weightKg: '185.00', warrantyMonths: 60 },
  },
  {
    sku: 'TNK-TR-9000-WHT',
    type: 'FINISHED_GOOD',
    name: '\u062e\u0632\u0627\u0646 \u0646\u0642\u0644 \u0645\u064a\u0627\u0647 9000 \u0644\u062a\u0631 \u0623\u0628\u064a\u0636',
    nameEn: 'Water transport tank 9000 L white',
    unit: 'PCS',
    category: 'Transport tanks',
    groupCode: 'TANK-TR',
    image: 'tank-transport-truck.jpg',
    description: 'White three-layer transport water tank, 9000 litres, with baffles and top inspection covers for tanker mounting.',
    tankSpec: { capacityLiters: 9000, shape: 'HORIZONTAL_CYLINDER', color: 'White', layers: 3, diameterMm: 1600, lengthMm: 5000, weightKg: '320.00', warrantyMonths: 36 },
  },
  {
    sku: 'TNK-UG-3000-BLU',
    type: 'FINISHED_GOOD',
    name: '\u062e\u0632\u0627\u0646 \u0645\u064a\u0627\u0647 \u0644\u0644\u062f\u0641\u0646 3000 \u0644\u062a\u0631 \u0623\u0632\u0631\u0642',
    nameEn: 'Underground water tank 3000 L blue',
    unit: 'PCS',
    category: 'Underground tanks',
    groupCode: 'TANK-UG',
    image: 'tank-underground.jpg',
    description: 'Blue two-layer underground water tank, 3000 litres, with ribbed cylindrical shell and sealed access neck.',
    tankSpec: { capacityLiters: 3000, shape: 'HORIZONTAL_CYLINDER', color: 'Blue', layers: 2, diameterMm: 1400, lengthMm: 2100, weightKg: '125.00', warrantyMonths: 60 },
  },
  {
    sku: 'TNK-SEP-3000-WHT',
    type: 'FINISHED_GOOD',
    name: '\u062e\u0632\u0627\u0646 \u0635\u0631\u0641 \u0635\u062d\u064a 3000 \u0644\u062a\u0631 \u0623\u0628\u064a\u0636',
    nameEn: 'Septic tank 3000 L white',
    unit: 'PCS',
    category: 'Septic tanks',
    groupCode: 'TANK-SEP',
    image: 'septic-tank.jpg',
    description: 'White two-layer septic tank, 3000 litres, with two green inspection covers and inlet/outlet baffles.',
    tankSpec: { capacityLiters: 3000, shape: 'RECTANGULAR', color: 'White', layers: 2, heightMm: 1400, lengthMm: 2400, widthMm: 1350, weightKg: '190.00', warrantyMonths: 60 },
  },
  {
    sku: 'TNK-CHM-1000-WHT',
    type: 'FINISHED_GOOD',
    name: '\u062e\u0632\u0627\u0646 \u0643\u064a\u0645\u064a\u0627\u0626\u064a 1000 \u0644\u062a\u0631 \u0623\u0628\u064a\u0636',
    nameEn: 'Chemical tank 1000 L white',
    unit: 'PCS',
    category: 'Chemical tanks',
    groupCode: 'TANK-CHM',
    image: 'ibc-chemical-tank.jpg',
    description: 'White 1000 litre chemical storage tank in a galvanized steel cage, with top fill cap and bottom dispensing valve.',
    tankSpec: { capacityLiters: 1000, shape: 'RECTANGULAR', color: 'White', layers: 1, heightMm: 1160, lengthMm: 1200, widthMm: 1000, weightKg: '62.00', warrantyMonths: 24 },
  },
  {
    sku: 'RM-PE-LLDPE',
    type: 'RAW_MATERIAL',
    name: '\u0628\u0648\u0644\u064a \u0625\u064a\u062b\u064a\u0644\u064a\u0646 \u062e\u0637\u064a \u0645\u0646\u062e\u0641\u0636 \u0627\u0644\u0643\u062b\u0627\u0641\u0629 (\u0645\u0633\u062d\u0648\u0642 \u0631\u0648\u062a\u0648\u0645\u0648\u0644\u062f\u064a\u0646\u063a)',
    nameEn: 'LLDPE rotomoulding powder',
    unit: 'KG',
    category: 'Polyethylene resin',
    groupCode: 'PE',
    image: 'polyethylene-pellets.jpg',
    description: 'Rotomoulding-grade linear low-density polyethylene powder, UV stabilized. IS 12701:1996 resin density 932-943 kg/m3, MFR 2.0-6.0 g/10 min.',
  },
  {
    sku: 'RM-PE-HDPE',
    type: 'RAW_MATERIAL',
    name: '\u0628\u0648\u0644\u064a \u0625\u064a\u062b\u064a\u0644\u064a\u0646 \u0639\u0627\u0644\u064a \u0627\u0644\u0643\u062b\u0627\u0641\u0629 (\u0645\u0633\u062d\u0648\u0642 \u0631\u0648\u062a\u0648\u0645\u0648\u0644\u062f\u064a\u0646\u063a)',
    nameEn: 'HDPE rotomoulding powder',
    unit: 'KG',
    category: 'Polyethylene resin',
    groupCode: 'PE',
    image: 'polyethylene-pellets.jpg',
    description: 'Rotomoulding-grade high-density polyethylene powder, UV stabilized, for stiffer tank walls and larger capacities.',
  },
  {
    sku: 'RM-MB-CARBON',
    type: 'RAW_MATERIAL',
    name: '\u0645\u0627\u0633\u062a\u0631 \u0628\u0627\u062a\u0634 \u0643\u0631\u0628\u0648\u0646 \u0623\u0633\u0648\u062f',
    nameEn: 'Carbon black masterbatch',
    unit: 'KG',
    category: 'Masterbatch',
    groupCode: 'MB',
    image: 'carbon-black.jpg',
    description: 'UV-stabilizing carbon black masterbatch for outdoor tanks. IS 12701:1996 requires 2.0-3.0% carbon black in the finished compound.',
  },
  {
    sku: 'RM-MB-UV',
    type: 'RAW_MATERIAL',
    name: '\u0645\u0627\u0633\u062a\u0631 \u0628\u0627\u062a\u0634 \u0645\u062b\u0628\u062a \u0644\u0644\u0623\u0634\u0639\u0629 \u0641\u0648\u0642 \u0627\u0644\u0628\u0646\u0641\u0633\u062c\u064a\u0629',
    nameEn: 'UV stabilizer masterbatch',
    unit: 'KG',
    category: 'Masterbatch',
    groupCode: 'MB',
    image: 'masterbatch-pellets.jpg',
    description: 'UV stabilizer and antioxidant masterbatch for polyethylene water tanks.',
  },
  {
    sku: 'RM-MB-CACO3',
    type: 'RAW_MATERIAL',
    name: '\u0645\u0627\u0633\u062a\u0631 \u0628\u0627\u062a\u0634 \u0643\u0631\u0628\u0648\u0646\u0627\u062a \u0627\u0644\u0643\u0627\u0644\u0633\u064a\u0648\u0645 (\u0623\u0628\u064a\u0636)',
    nameEn: 'Calcium carbonate filler masterbatch',
    unit: 'KG',
    category: 'Masterbatch',
    groupCode: 'MB',
    image: 'masterbatch-pellets.jpg',
    description: 'White calcium carbonate filler masterbatch used to control wall stiffness and cost in rotomoulded parts.',
  },
  {
    sku: 'RM-ADD-AO',
    type: 'RAW_MATERIAL',
    name: '\u0645\u0636\u0627\u062f \u0623\u0643\u0633\u062f\u0629 \u0648\u0645\u062b\u0628\u062a \u062d\u0631\u0627\u0631\u064a',
    nameEn: 'Antioxidant heat stabilizer',
    unit: 'KG',
    category: 'Additives and stabilizers',
    groupCode: 'ADD',
    image: 'masterbatch-pellets.jpg',
    description: 'Phenolic antioxidant and heat stabilizer blend for the rotomoulding cycle and long outdoor service life.',
  },
  {
    sku: 'RM-INSERT-BRASS-12',
    type: 'RAW_MATERIAL',
    name: '\u0642\u0627\u0628\u0633 \u0646\u062d\u0627\u0633\u064a \u0645\u0644\u0648\u0644\u0628 1/2 \u0625\u0646\u0634',
    nameEn: 'Brass threaded insert 1/2 inch',
    unit: 'PCS',
    category: 'Tank fittings and parts',
    groupCode: 'FITTINGS',
    image: 'brass-fittings.jpg',
    description: 'Brass threaded insert moulded into the tank wall for inlet and outlet fittings.',
  },
  {
    sku: 'RM-PLUG-BRASS-34',
    type: 'RAW_MATERIAL',
    name: '\u0633\u062f\u0627\u062f\u0629 \u0646\u062d\u0627\u0633\u064a\u0629 \u0645\u0644\u0648\u0644\u0628\u0629 3/4 \u0625\u0646\u0634',
    nameEn: 'Brass threaded plug 3/4 inch',
    unit: 'PCS',
    category: 'Tank fittings and parts',
    groupCode: 'FITTINGS',
    image: 'brass-plug.jpg',
    description: 'Male brass NPT threaded plug used to blank spare tank ports and drain bosses.',
  },
  {
    sku: 'RM-LID-THREADED',
    type: 'RAW_MATERIAL',
    name: '\u063a\u0637\u0627\u0621 \u062e\u0632\u0627\u0646 \u0645\u0644\u0648\u0644\u0628 \u0623\u0633\u0648\u062f',
    nameEn: 'Black threaded tank lid',
    unit: 'PCS',
    category: 'Tank fittings and parts',
    groupCode: 'FITTINGS',
    image: 'filler-cap.jpg',
    description: 'Black plastic threaded inspection lid for closing the tank fill opening.',
  },
  {
    sku: 'RM-GASKET-EPDM',
    type: 'RAW_MATERIAL',
    name: '\u062d\u0644\u0642\u0629 \u0625\u062d\u0643\u0627\u0645 EPDM',
    nameEn: 'EPDM gasket',
    unit: 'PCS',
    category: 'Tank fittings and parts',
    groupCode: 'FITTINGS',
    image: 'tank-fittings-gaskets.jpg',
    description: 'EPDM rubber gasket for sealing tank outlets, lids and fittings.',
  },
  {
    sku: 'CN-FILM-STRETCH',
    type: 'CONSUMABLE',
    name: '\u0641\u064a\u0644\u0645 \u062a\u0645\u062f\u064a\u062f \u0644\u062a\u063a\u0644\u064a\u0641 \u0627\u0644\u0645\u0646\u0635\u0627\u062a',
    nameEn: 'Pallet stretch wrap film',
    unit: 'KG',
    category: 'Packaging materials',
    groupCode: 'PACK',
    image: 'stretch-wrap-pallet.jpg',
    description: 'Polyethylene stretch film for wrapping finished tanks and parts on pallets before delivery.',
  },
  {
    sku: 'CN-DIESEL',
    type: 'CONSUMABLE',
    name: '\u062f\u064a\u0632\u0644',
    nameEn: 'Diesel fuel',
    unit: 'L',
    category: 'Fuel',
    groupCode: 'FUEL',
    image: 'diesel-tank.jpg',
    description: 'Diesel fuel for the generator and the factory vehicles.',
  },
  {
    sku: 'CN-OIL-HYD',
    type: 'CONSUMABLE',
    name: '\u0632\u064a\u062a \u0647\u064a\u062f\u0631\u0648\u0644\u064a\u0643\u064a ISO 46',
    nameEn: 'Hydraulic oil ISO 46',
    unit: 'L',
    category: 'Oils and lubricants',
    groupCode: 'LUBE',
    image: 'oil-pouring.jpg',
    description: 'Anti-wear hydraulic oil ISO VG 46 for the mould clamping and handling equipment.',
  },
  {
    sku: 'CN-OIL-ENGINE',
    type: 'CONSUMABLE',
    name: '\u0632\u064a\u062a \u0645\u062d\u0631\u0643 15W-40',
    nameEn: 'Engine oil 15W-40',
    unit: 'L',
    category: 'Oils and lubricants',
    groupCode: 'LUBE',
    image: 'engine-oil-bottle.jpg',
    description: 'Diesel engine oil 15W-40 for the generator and factory trucks.',
  },
  {
    sku: 'CN-BEARING-6204',
    type: 'CONSUMABLE',
    name: '\u0631\u0648\u0644\u0645\u0627\u0646 \u0628\u0644\u064a 6204-2RS',
    nameEn: 'Ball bearing 6204-2RS',
    unit: 'PCS',
    category: 'Spare parts',
    groupCode: 'SPARE',
    image: 'ball-bearing.jpg',
    description: 'Sealed deep-groove ball bearing 6204-2RS for rotomoulding machine carriages and blowers.',
  },
  {
    sku: 'CN-CLAMP-SET',
    type: 'CONSUMABLE',
    name: '\u0637\u0642\u0645 \u0645\u0644\u0627\u0642\u0637 \u0648\u0631\u0634\u0629',
    nameEn: 'Workshop clamp set',
    unit: 'PCS',
    category: 'Spare parts',
    groupCode: 'SPARE',
    image: 'workshop-clamps.jpg',
    description: 'Assorted heavy-duty clamps for mould frames, jigs and workshop repairs.',
  },
  {
    sku: 'TR-WATER-PUMP-750',
    type: 'TRADED_GOOD',
    name: '\u0645\u0636\u062e\u0629 \u0645\u064a\u0627\u0647 \u0643\u0647\u0631\u0628\u0627\u0626\u064a\u0629 750 \u0648\u0627\u0637',
    nameEn: 'Electric water pump 750 W',
    unit: 'PCS',
    category: 'Trading goods',
    groupCode: 'TRADE',
    image: 'water-pump.jpg',
    description: 'Domestic electric jet water pump, 750 W, with automatic pressure switch for rooftop tank systems.',
  },
  {
    sku: 'TR-HOSE-25M',
    type: 'TRADED_GOOD',
    name: '\u062e\u0631\u0637\u0648\u0645 \u0645\u064a\u0627\u0647 \u0645\u0642\u0648\u0649 25 \u0645\u062a\u0631',
    nameEn: 'Reinforced water hose 25 m',
    unit: 'PCS',
    category: 'Trading goods',
    groupCode: 'TRADE',
    image: 'garden-hose.jpg',
    description: 'Braided PVC garden hose, 25 metre coil with threaded end connectors, for tank filling and irrigation.',
  },
  {
    sku: 'TR-VALVE-BALL-1',
    type: 'TRADED_GOOD',
    name: '\u0645\u062d\u0628\u0633 \u0643\u0631\u0648\u064a 1 \u0625\u0646\u0634',
    nameEn: 'Ball valve 1 inch',
    unit: 'PCS',
    category: 'Trading goods',
    groupCode: 'TRADE',
    image: 'ball-valve.jpg',
    description: 'Flanged lever ball valve, 1 inch, for water and chemical tank pipework.',
  },
  {
    sku: 'TR-IBC-1000',
    type: 'TRADED_GOOD',
    name: '\u062d\u0627\u0648\u064a\u0629 IBC \u0633\u0639\u0629 1000 \u0644\u062a\u0631',
    nameEn: 'IBC container 1000 L',
    unit: 'PCS',
    category: 'Trading goods',
    groupCode: 'TRADE',
    image: 'ibc-totes-yard.jpg',
    description: 'Reconditioned 1000 litre IBC composite container with galvanized cage and pallet base.',
  },
  {
    sku: 'TR-GATE-VALVE-2',
    type: 'TRADED_GOOD',
    name: '\u0645\u062d\u0628\u0633 \u0628\u0648\u0627\u0628\u0629 2 \u0625\u0646\u0634',
    nameEn: 'Gate valve 2 inch',
    unit: 'PCS',
    category: 'Trading goods',
    groupCode: 'TRADE',
    image: 'gate-valves.jpg',
    description: 'Threaded gate valve, 2 inch, for mains water and irrigation lines.',
  },
  {
    sku: 'TR-JERRYCAN-20L',
    type: 'TRADED_GOOD',
    name: '\u062c\u0631\u0643\u0644 \u0645\u0639\u062f\u0646\u064a 20 \u0644\u062a\u0631',
    nameEn: 'Steel jerrycan 20 L',
    unit: 'PCS',
    category: 'Trading goods',
    groupCode: 'TRADE',
    image: 'jerrycans.jpg',
    description: '20 litre steel jerrycan with three-bar handle and locking cap for fuel and oil transport.',
  },
  {
    sku: 'TR-DRUM-200L',
    type: 'TRADED_GOOD',
    name: '\u0628\u0631\u0645\u064a\u0644 \u0645\u0639\u062f\u0646\u064a 200 \u0644\u062a\u0631',
    nameEn: 'Steel drum 200 L',
    unit: 'PCS',
    category: 'Trading goods',
    groupCode: 'TRADE',
    image: 'steel-drum.jpg',
    description: '200 litre steel drum with removable bung caps for oil and chemical storage.',
  },
  {
    sku: 'TR-PIPE-NIPPLE-1',
    type: 'TRADED_GOOD',
    name: '\u0648\u0635\u0644\u0629 \u0623\u0646\u0628\u0648\u0628 \u0645\u0644\u0648\u0644\u0628\u0629 1 \u0625\u0646\u0634',
    nameEn: 'Threaded pipe nipple 1 inch',
    unit: 'PCS',
    category: 'Trading goods',
    groupCode: 'TRADE',
    image: 'pipe-nipples.jpg',
    description: 'Galvanized steel threaded pipe nipple, 1 inch, for tank outlet connections.',
  },
];

// Opening stock of the starter catalogue, in each item's unit. The demo needs
// stock on hand so the customer catalogue, cart and order flow can be tried end
// to end instead of showing every row as out of stock. A cost is derived from
// the item type only for the weighted-average balance of the demo ledger; real
// purchase invoices replace it in production.
const OPENING_STOCK = {
  'TNK-H-500-BLU': 18,
  'TNK-H-1000-BLU': 14,
  'TNK-V-1000-BLK': 20,
  'TNK-V-2000-BLU': 12,
  'TNK-V-5000-BLU': 6,
  'TNK-HC-5000-WHT': 4,
  'TNK-TR-9000-WHT': 3,
  'TNK-UG-3000-BLU': 5,
  'TNK-SEP-3000-WHT': 5,
  'TNK-CHM-1000-WHT': 7,
  'RM-PE-LLDPE': 1200,
  'RM-PE-HDPE': 800,
  'RM-MB-CARBON': 150,
  'RM-MB-UV': 120,
  'RM-MB-CACO3': 600,
  'RM-ADD-AO': 100,
  'RM-INSERT-BRASS-12': 500,
  'RM-PLUG-BRASS-34': 400,
  'RM-LID-THREADED': 300,
  'RM-GASKET-EPDM': 800,
  'CN-FILM-STRETCH': 250,
  'CN-DIESEL': 1500,
  'CN-OIL-HYD': 300,
  'CN-OIL-ENGINE': 250,
  'CN-BEARING-6204': 80,
  'CN-CLAMP-SET': 25,
  'TR-WATER-PUMP-750': 40,
  'TR-HOSE-25M': 60,
  'TR-VALVE-BALL-1': 150,
  'TR-IBC-1000': 10,
  'TR-GATE-VALVE-2': 90,
  'TR-JERRYCAN-20L': 60,
  'TR-DRUM-200L': 35,
  'TR-PIPE-NIPPLE-1': 200,
};
const DEFAULT_OPENING_QTY = 50;
const OPENING_COST_SYP_BY_TYPE = {
  FINISHED_GOOD: '500000',
  RAW_MATERIAL: '10000',
  CONSUMABLE: '12000',
  TRADED_GOOD: '200000',
};
const OPENING_DOC_NO = 'SEED-OPENING';

const SEED_IMAGES_DIR = fileURLToPath(new URL('./seed-images/', import.meta.url));
const DEFAULT_SUPABASE_BUCKET = 'bkdash-item-images';

function imageKeyOf(image) {
  return `seed/images/${image}`;
}

// Every image referenced by a seeded category or item is uploaded, once.
const REFERENCED_IMAGES = [
  ...new Set([...CATEGORIES.map((category) => category.image), ...ITEMS.map((item) => item.image)]),
].sort();

const KINDS = new Set(['WEIGHT', 'VOLUME', 'COUNT', 'LENGTH']);
const TANK_SHAPES = new Set([
  'VERTICAL_CYLINDER',
  'HORIZONTAL_CYLINDER',
  'RECTANGULAR',
  'CONICAL',
  'OTHER',
]);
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
  if (!existsSync(path.join(SEED_IMAGES_DIR, category.image))) {
    console.error(`seed: category ${category.nameEn} references missing image ${category.image}`);
    process.exit(1);
  }
}

const categoryNames = new Set(CATEGORIES.map((category) => category.nameEn.toLowerCase()));
for (const item of ITEMS) {
  if (!ITEM_TYPES.has(item.type)) {
    console.error(`seed: item ${item.sku} has an unknown type ${item.type}`);
    process.exit(1);
  }
  if (item.sku.length > 40 || item.name.length > 160 || item.nameEn.length > 160) {
    console.error(`seed: item ${item.sku} exceeds the column widths`);
    process.exit(1);
  }
  if (!categoryNames.has(item.category.toLowerCase())) {
    console.error(`seed: item ${item.sku} names unknown category ${item.category}`);
    process.exit(1);
  }
  if (!existsSync(path.join(SEED_IMAGES_DIR, item.image))) {
    console.error(`seed: item ${item.sku} references missing image ${item.image}`);
    process.exit(1);
  }
  if (item.type === 'FINISHED_GOOD' && (!item.tankSpec || !TANK_SHAPES.has(item.tankSpec.shape))) {
    console.error(`seed: finished item ${item.sku} needs a tank spec with a known shape`);
    process.exit(1);
  }
  if (item.type !== 'FINISHED_GOOD' && item.tankSpec) {
    console.error(`seed: non-finished item ${item.sku} must not carry a tank spec`);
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

function parseSupabaseProjectUrl(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error('invalid SUPABASE_URL');
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.hostname === '') {
    throw new Error('invalid SUPABASE_URL');
  }
  const pathname = url.pathname
    .replace(/\/+$/, '')
    .replace(/\/storage\/v1$/, '')
    .replace(/\/+$/, '');
  return `${url.origin}${pathname}`;
}

function encodeObjectKey(key) {
  return key.split('/').map(encodeURIComponent).join('/');
}

/**
 * Uploads the catalog images to the Supabase Storage bucket using the
 * service-role key. Stable keys are written with `x-upsert: true` so a rerun
 * replaces the earlier renditions instead of failing on an existing object.
 */
async function uploadSeedImages(files, { url, serviceRoleKey, bucket }) {
  const storageUrl = `${parseSupabaseProjectUrl(url)}/storage/v1`;
  const authHeaders = {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
  };
  const timeout = () => AbortSignal.timeout(45000);

  const bucketCheck = await fetch(`${storageUrl}/bucket/${encodeURIComponent(bucket)}`, {
    headers: authHeaders,
    signal: timeout(),
  });
  if (bucketCheck.status === 404) {
    const created = await fetch(`${storageUrl}/bucket`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: bucket, name: bucket, public: false }),
      signal: timeout(),
    });
    if (!created.ok && created.status !== 409) {
      throw new Error(`bucket create failed: HTTP ${created.status}`);
    }
  } else if (!bucketCheck.ok) {
    throw new Error(`bucket check failed: HTTP ${bucketCheck.status}`);
  }

  let uploaded = 0;
  for (const file of files) {
    const body = await readFile(path.join(SEED_IMAGES_DIR, file));
    if (body.length < 3 || body[0] !== 0xff || body[1] !== 0xd8 || body[2] !== 0xff) {
      throw new Error(`image ${file} is not a JPEG`);
    }
    const objectPath = `${encodeURIComponent(bucket)}/${encodeObjectKey(imageKeyOf(file))}`;
    const stored = await fetch(`${storageUrl}/object/${objectPath}`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'image/jpeg', 'x-upsert': 'true' },
      body: new Uint8Array(body),
      signal: timeout(),
    });
    if (!stored.ok) {
      const detail = (await stored.text().catch(() => '')).slice(0, 200);
      throw new Error(`image upload ${file} failed: HTTP ${stored.status}${detail ? ` (${detail})` : ''}`);
    }
    uploaded += 1;
  }
  return uploaded;
}

async function maybeUploadImages() {
  const isTest = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
  const setting = (process.env.SEED_UPLOAD_IMAGES ?? '').trim().toLowerCase();
  const requested = ['1', 'true', 'yes', 'on'].includes(setting) || process.argv.includes('--upload-images');
  const disabled = ['0', 'false', 'no', 'off'].includes(setting);
  if (isTest || disabled) {
    console.log('seed: catalog image upload skipped (test or disabled)');
    return;
  }
  const supabaseUrl = (process.env.SUPABASE_URL ?? '').trim();
  const supabaseKey = (process.env.SUPABASE_SERVICE_ROLE_KEY ?? '').trim();
  if (!requested && (supabaseUrl === '' || supabaseKey === '')) {
    console.log(
      'seed: Supabase credentials not set - catalog image keys assigned, objects not uploaded',
    );
    return;
  }
  if (supabaseUrl === '' || supabaseKey === '') {
    throw new Error('SEED_UPLOAD_IMAGES requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY');
  }
  const bucket = (process.env.SUPABASE_STORAGE_BUCKET ?? '').trim() || DEFAULT_SUPABASE_BUCKET;
  const uploaded = await uploadSeedImages(REFERENCED_IMAGES, {
    url: supabaseUrl,
    serviceRoleKey: supabaseKey,
    bucket,
  });
  console.log(
    `seed: uploaded ${uploaded} catalog image(s) to Supabase Storage bucket ${bucket}`,
  );
}

try {
  await maybeUploadImages();
} catch (error) {
  console.error(`seed: image upload failed - ${error.message}`);
  process.exit(1);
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
    console.log(`seed: units already present (${existing} rows) - left untouched`);
  } else {
    console.log(
      `seed: ${created} unit(s) created (${UNITS.map((u) => u.code).join(', ')}); ${existing} in total`,
    );
  }

  let categoriesCreated = 0;
  let categoriesRepaired = 0;
  for (const category of CATEGORIES) {
    const imageKey = imageKeyOf(category.image);
    const found = await pool.query(
      `SELECT id, image_key FROM item_categories
       WHERE name = $1 OR (name_en IS NOT NULL AND lower(name_en) = lower($2))
       ORDER BY (image_key IS NOT NULL) DESC, created_at ASC
       LIMIT 1`,
      [category.name, category.nameEn],
    );
    if (found.rows.length > 0) {
      if (found.rows[0].image_key === null) {
        const repaired = await pool.query(
          `UPDATE item_categories
           SET image_key = $1, updated_at = now()
           WHERE id = $2 AND image_key IS NULL
           RETURNING id`,
          [imageKey, found.rows[0].id],
        );
        categoriesRepaired += repaired.rows.length;
      }
      continue;
    }
    const result = await pool.query(
      `INSERT INTO item_categories
         (id, name, name_en, item_type, sort_order, is_active, sizes, image_key, created_at, updated_at)
       VALUES ($1, $2, $3, $6::"ItemType", $4, true, $5::int[], $7, now(), now())
       RETURNING id`,
      [
        uuidV7(),
        category.name,
        category.nameEn,
        category.sortOrder,
        category.sizes,
        category.itemType,
        imageKey,
      ],
    );
    categoriesCreated += result.rows.length;
  }

  const categoryRows = await pool.query(
    `SELECT id, name, name_en FROM item_categories ORDER BY created_at ASC, id ASC`,
  );
  const categoryByName = new Map();
  for (const row of categoryRows.rows) {
    categoryByName.set(row.name, row.id);
    if (row.name_en) categoryByName.set(`en:${row.name_en.toLowerCase()}`, row.id);
  }
  console.log(
    `seed: ${categoriesCreated} categor${categoriesCreated === 1 ? 'y' : 'ies'} created` +
      `${categoriesRepaired > 0 ? `, ${categoriesRepaired} image key(s) repaired` : ''}; ` +
      `${categoryRows.rowCount} in total`,
  );

  let itemsCreated = 0;
  let itemsRepaired = 0;
  const itemIdsBySku = new Map();
  for (const item of ITEMS) {
    const categoryId = categoryByName.get(`en:${item.category.toLowerCase()}`);
    if (!categoryId) {
      console.error(`seed: category ${item.category} is missing after the insert`);
      process.exit(1);
    }
    const imageKey = imageKeyOf(item.image);
    const result = await pool.query(
      `INSERT INTO items
         (id, sku, type, name, name_en, description, category_id, unit_code,
          group_code, allow_negative, image_key, is_active, version, created_at, updated_at)
       VALUES ($1, $2, $3::"ItemType", $4, $5, $6, $7, $8, $9, $10, $11, true, 1, now(), now())
       ON CONFLICT (sku) DO UPDATE
         SET image_key = EXCLUDED.image_key
         WHERE items.image_key IS NULL AND items.is_active = true
       RETURNING id, (xmax = 0) AS inserted`,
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
        imageKey,
      ],
    );
    let itemId;
    if (result.rows.length > 0) {
      itemId = result.rows[0].id;
      if (result.rows[0].inserted) {
        itemsCreated += 1;
      } else {
        itemsRepaired += 1;
      }
    } else {
      // An existing row the conflict update deliberately left untouched
      // (archived, or already carrying an image key).
      const existingItem = await pool.query('SELECT id FROM items WHERE sku = $1', [item.sku]);
      itemId = existingItem.rows[0]?.id;
      if (!itemId) {
        throw new Error(`item ${item.sku} disappeared after insert`);
      }
    }
    itemIdsBySku.set(item.sku, itemId);
    if (item.tankSpec) {
      const spec = item.tankSpec;
      await pool.query(
        `INSERT INTO tank_specs
           (item_id, capacity_liters, shape, color, layers, height_mm, diameter_mm,
            length_mm, width_mm, weight_kg, warranty_months)
         VALUES ($1, $2, $3::"TankShape", $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (item_id) DO NOTHING`,
        [
          itemId,
          spec.capacityLiters,
          spec.shape,
          spec.color,
          spec.layers ?? null,
          spec.heightMm ?? null,
          spec.diameterMm ?? null,
          spec.lengthMm ?? null,
          spec.widthMm ?? null,
          spec.weightKg ?? null,
          spec.warrantyMonths ?? null,
        ],
      );
    }
  }

  // Opening stock: one confirmed OPENING adjustment, its lines, the balances
  // and the matching ledger movements, all in one transaction. The seeded
  // document number makes the step idempotent: a second run leaves the stocks
  // (and any later movements) untouched.
  const opening = await pool.query(
    'SELECT id FROM stock_adjustments WHERE doc_no = $1',
    [OPENING_DOC_NO],
  );
  if (opening.rows.length > 0) {
    console.log(`seed: opening stock already present (${OPENING_DOC_NO}) - left untouched`);
  } else {
    const adjustmentId = uuidV7();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO stock_adjustments
           (id, doc_no, type, status, reason, business_date, version, confirmed_at, created_at, updated_at)
         VALUES ($1, $2, 'OPENING'::"AdjustmentType", 'CONFIRMED'::"DocStatus",
                 'Seed opening stock', CURRENT_DATE, 1, now(), now(), now())`,
        [adjustmentId, OPENING_DOC_NO],
      );
      await client.query(
        `INSERT INTO status_history (id, entity_type, entity_id, from_status, to_status, created_at)
         VALUES ($1, 'StockAdjustment', $2, 'DRAFT', 'CONFIRMED', now())`,
        [uuidV7(), adjustmentId],
      );
      let lineNo = 0;
      for (const item of ITEMS) {
        const itemId = itemIdsBySku.get(item.sku);
        if (!itemId) continue;
        const quantity = OPENING_STOCK[item.sku] ?? DEFAULT_OPENING_QTY;
        const unitCost = OPENING_COST_SYP_BY_TYPE[item.type] ?? '0';
        const value = (Number(quantity) * Number(unitCost)).toFixed(4);
        // An existing balance (a database seeded before opening stock
        // existed) already owns that item's quantity: leave it untouched
        // instead of writing an adjustment line with no matching movement.
        const balance = await client.query(
          `INSERT INTO stock_balances
             (item_id, on_hand, reserved, avg_cost_base, value_base, last_movement_at, version)
           VALUES ($1, $2, 0, $3, $4, now(), 1)
           ON CONFLICT (item_id) DO NOTHING
           RETURNING item_id`,
          [itemId, quantity, unitCost, value],
        );
        if (balance.rows.length === 0) continue;
        const lineId = uuidV7();
        lineNo += 1;
        await client.query(
          `INSERT INTO stock_adjustment_lines
             (id, adjustment_id, item_id, line_no, system_qty, counted_qty, delta_qty, unit_cost_base, note)
           VALUES ($1, $2, $3, $4, 0, $5, $5, $6, 'Seed opening stock')`,
          [lineId, adjustmentId, itemId, lineNo, quantity, unitCost],
        );
        await client.query(
          `INSERT INTO stock_movements
             (id, item_id, type, quantity, unit_cost_base, value_base, balance_after,
              avg_cost_after, source_type, source_id, source_line_id, idempotency_key,
              business_date, occurred_at, note)
           VALUES ($1, $2, 'OPENING'::"MovementType", $3, $4, $5, $3, $4,
                   'STOCK_ADJUSTMENT'::"StockSourceType", $6, $7, $8,
                   CURRENT_DATE, now(), 'Seed opening stock')`,
          [
            uuidV7(),
            itemId,
            quantity,
            unitCost,
            value,
            adjustmentId,
            lineId,
            `STOCK_ADJUSTMENT:${adjustmentId}:${lineId}:1`,
          ],
        );
      }
      await client.query('COMMIT');
      console.log(`seed: opening stock created for ${lineNo} item(s)`);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  const itemRows = await pool.query('SELECT count(*)::int AS n FROM items');
  console.log(
    `seed: ${itemsCreated} item(s) created` +
      `${itemsRepaired > 0 ? `, ${itemsRepaired} image key(s) repaired` : ''}; ` +
      `${itemRows.rows[0].n} in total`,
  );
} catch (error) {
  console.error(`seed: failed - ${error.message}`);
  process.exit(1);
} finally {
  await pool.end();
}
