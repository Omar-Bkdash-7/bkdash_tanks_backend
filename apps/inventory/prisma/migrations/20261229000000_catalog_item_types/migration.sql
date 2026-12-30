-- Item-type options for the Staff item form: a category belongs to one item
-- type (null = every type) and a unit lists the item types it appears for
-- (empty = every type). Existing seeded categories and units are backfilled;
-- custom rows stay shared until an admin assigns a type.

ALTER TABLE "item_categories"
  ADD COLUMN "item_type" "ItemType";

ALTER TABLE "units"
  ADD COLUMN "item_types" "ItemType"[] NOT NULL DEFAULT ARRAY[]::"ItemType"[];

-- Seeded tank categories are finished goods.
UPDATE "item_categories"
SET "item_type" = 'FINISHED_GOOD'
WHERE "name_en" IN (
  'Horizontal',
  'Vertical',
  'Horizontal cylindrical',
  'Transport tanks',
  'Underground tanks',
  'Septic tanks',
  'Chemical tanks'
);

-- Seeded raw-material categories.
UPDATE "item_categories"
SET "item_type" = 'RAW_MATERIAL'
WHERE "name_en" IN (
  'Polyethylene resin',
  'Masterbatch',
  'Additives and stabilizers',
  'Tank fittings and parts'
);

-- Seeded consumable categories (packaging film is a consumable in the seed).
UPDATE "item_categories"
SET "item_type" = 'CONSUMABLE'
WHERE "name_en" IN (
  'Packaging materials',
  'Fuel',
  'Oils and lubricants',
  'Spare parts'
);

-- Default categories for trading goods, so the form has an option for that
-- type on an existing database. The inventory seed creates it too and skips
-- the row by name when it is already present.
INSERT INTO "item_categories"
  ("id", "name", "name_en", "item_type", "sort_order", "is_active", "sizes", "created_at", "updated_at")
VALUES
  (
    '018f0000-0000-7000-8000-000000000104',
    U&'\0628\0636\0627\0626\0639 \0645\062a\0627\062c\0631\0629',
    'Trading goods',
    'TRADED_GOOD',
    310,
    true,
    ARRAY[]::INTEGER[],
    CURRENT_TIMESTAMP,
    CURRENT_TIMESTAMP
  )
ON CONFLICT ("id") DO NOTHING;

-- Default unit availability per item type. PCS stays valid for every kind
-- because fittings, containers and tanks are counted as well as weighed.
UPDATE "units"
SET "item_types" = ARRAY['RAW_MATERIAL', 'CONSUMABLE', 'TRADED_GOOD']::"ItemType"[]
WHERE "code" = 'KG';

UPDATE "units"
SET "item_types" = ARRAY['RAW_MATERIAL', 'TRADED_GOOD']::"ItemType"[]
WHERE "code" = 'TON';

UPDATE "units"
SET "item_types" = ARRAY['FINISHED_GOOD', 'CONSUMABLE', 'TRADED_GOOD']::"ItemType"[]
WHERE "code" = 'L';

UPDATE "units"
SET "item_types" = ARRAY['RAW_MATERIAL', 'CONSUMABLE', 'FINISHED_GOOD', 'TRADED_GOOD']::"ItemType"[]
WHERE "code" = 'PCS';
