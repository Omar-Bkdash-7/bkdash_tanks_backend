-- Category tank sizes and image, plus the three default finished-product
-- categories. Sizes are capacities in liters (ascending, unique) that the
-- finished-product form offers once the category is picked.

ALTER TABLE "item_categories"
  ADD COLUMN "sizes" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[],
  ADD COLUMN "image_key" VARCHAR(200);

-- Default tank categories: horizontal (rectangular tanks), vertical, and
-- horizontal cylindrical. Arabic names are Unicode escapes so the migration
-- source stays ASCII, like the inventory seed.
INSERT INTO "item_categories"
  ("id", "name", "name_en", "sort_order", "is_active", "sizes", "created_at", "updated_at")
VALUES
  (
    '018f0000-0000-7000-8000-000000000101',
    U&'\0623\0641\0642\064a',
    'Horizontal',
    10,
    true,
    ARRAY[200, 250, 300, 500, 550, 650, 700, 750, 1000],
    CURRENT_TIMESTAMP,
    CURRENT_TIMESTAMP
  ),
  (
    '018f0000-0000-7000-8000-000000000102',
    U&'\0639\0645\0648\062f\064a',
    'Vertical',
    20,
    true,
    ARRAY[500, 1000, 1500, 2000, 3000, 5000],
    CURRENT_TIMESTAMP,
    CURRENT_TIMESTAMP
  ),
  (
    '018f0000-0000-7000-8000-000000000103',
    U&'\0623\0641\0642\064a \0623\0633\0637\0648\0627\0646\064a',
    'Horizontal cylindrical',
    30,
    true,
    ARRAY[500, 1000, 2000],
    CURRENT_TIMESTAMP,
    CURRENT_TIMESTAMP
  )
ON CONFLICT ("id") DO NOTHING;
