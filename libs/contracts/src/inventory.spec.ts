import { describe, expect, it } from 'vitest';
import {
  adjustmentCreateMessageSchema,
  businessDateSchema,
  categoryCreateMessageSchema,
  categoryUpdateMessageSchema,
  itemCreateMessageSchema,
  itemUpdateMessageSchema,
  itemUpdateResponseSchema,
  unitCreateMessageSchema,
  unitUpdateMessageSchema,
  unitUpdateResponseSchema,
} from './inventory.js';

/**
 * Stock movements are dated in the factory's calendar: `2026-02-31` is not a
 * day, and a shape-only regex would have let the service store 3 March for it.
 */
describe('inventory business dates', () => {
  it('refuses a day that does not exist and accepts a real one', () => {
    expect(businessDateSchema.safeParse('2026-02-31').success).toBe(false);
    expect(businessDateSchema.safeParse('2026-04-31').success).toBe(false);
    expect(businessDateSchema.safeParse('2026-02-28').success).toBe(true);
    expect(businessDateSchema.safeParse('next monday').success).toBe(false);
  });

  it('knows leap years', () => {
    expect(businessDateSchema.safeParse('2024-02-29').success).toBe(true);
    expect(businessDateSchema.safeParse('2025-02-29').success).toBe(false);
  });

  it('applies the same rule to a movement message', () => {
    const result = adjustmentCreateMessageSchema.safeParse({
      actor: { userId: '0190f0aa-0000-7000-8000-0000000000ee' },
      businessDate: '2026-02-31',
      reason: 'count',
      lines: [],
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues.some((issue) => issue.path[0] === 'businessDate')).toBe(true);
  });
});

describe('inventory image keys', () => {
  const actor = { userId: '0190f0aa-0000-7000-8000-0000000000ee' };
  const itemId = '0190f0aa-0000-7000-8000-0000000000a1';
  const itemCreate = {
    actor,
    sku: 'RAW-1',
    type: 'RAW_MATERIAL',
    name: 'Raw material',
    unitCode: 'KG',
    imageKey: 'items/kept.png',
  };

  it('requires an item-prefixed image key on create', () => {
    expect(itemCreateMessageSchema.safeParse(itemCreate).success).toBe(true);
    const withoutImage = { ...itemCreate };
    delete (withoutImage as { imageKey?: string }).imageKey;
    const result = itemCreateMessageSchema.safeParse(withoutImage);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues.some((issue) => issue.path[0] === 'imageKey')).toBe(true);
  });

  it('accepts item-prefixed keys on create and update', () => {
    expect(itemCreateMessageSchema.safeParse(itemCreate).success).toBe(true);
    expect(
      itemUpdateMessageSchema.safeParse({
        actor,
        itemId,
        imageKey: 'items/kept.png',
      }).success,
    ).toBe(true);
  });

  it('refuses clearing the image key on update', () => {
    const result = itemUpdateMessageSchema.safeParse({
      actor,
      itemId,
      imageKey: null,
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues.some((issue) => issue.path[0] === 'imageKey')).toBe(true);
  });

  it('accepts image_required as an update refusal', () => {
    expect(
      itemUpdateResponseSchema.safeParse({
        ok: false,
        reason: 'image_required',
      }).success,
    ).toBe(true);
  });

  it('refuses category, arbitrary and null keys on update', () => {
    for (const imageKey of ['categories/kept.png', 'other/kept.png', '/kept.png']) {
      expect(itemCreateMessageSchema.safeParse({ ...itemCreate, imageKey }).success).toBe(false);
      expect(
        itemUpdateMessageSchema.safeParse({
          actor,
          itemId,
          imageKey,
        }).success,
      ).toBe(false);
    }
  });
});

describe('catalog item-type options', () => {
  const actor = { userId: '0190f0aa-0000-7000-8000-0000000000ee' };
  const categoryId = '0190f0aa-0000-7000-8000-0000000000c1';

  it('normalizes a unit code and accepts item types', () => {
    const parsed = unitCreateMessageSchema.parse({
      actor,
      code: ' bag ',
      name: 'Bag',
      kind: 'COUNT',
      itemTypes: ['RAW_MATERIAL', 'CONSUMABLE'],
    });
    expect(parsed.code).toBe('BAG');
    expect(parsed.itemTypes).toEqual(['RAW_MATERIAL', 'CONSUMABLE']);
    expect(
      unitCreateMessageSchema.safeParse({
        actor,
        code: 'BAG',
        name: 'Bag',
        kind: 'PIECE',
      }).success,
    ).toBe(false);
    expect(
      unitCreateMessageSchema.safeParse({
        actor,
        code: 'bad/code',
        name: 'Bag',
        kind: 'COUNT',
      }).success,
    ).toBe(false);
  });

  it('normalizes the unit code on update and item writes', () => {
    expect(unitUpdateMessageSchema.parse({ actor, code: ' bag ', name: 'Bag' }).code).toBe('BAG');
    expect(unitUpdateMessageSchema.safeParse({ actor, code: 'b/g' }).success).toBe(false);
    expect(
      itemCreateMessageSchema.parse({
        actor,
        sku: 'RAW-1',
        type: 'RAW_MATERIAL',
        name: 'Raw material',
        unitCode: 'kg',
        imageKey: 'items/kept.png',
      }).unitCode,
    ).toBe('KG');
    expect(
      itemUpdateMessageSchema.parse({ actor, itemId: categoryId, unitCode: 'ton' }).unitCode,
    ).toBe('TON');
  });

  it('accepts an empty unit item-type list as every type', () => {
    const parsed = unitUpdateMessageSchema.parse({
      actor,
      code: 'BAG',
      itemTypes: [],
    });
    expect(parsed.itemTypes).toEqual([]);
    expect(
      unitUpdateResponseSchema.safeParse({
        ok: false,
        reason: 'not_found',
      }).success,
    ).toBe(true);
  });

  it('accepts a category item type and clearing it with null', () => {
    expect(
      categoryCreateMessageSchema.parse({
        actor,
        name: 'Red material',
        itemType: 'RAW_MATERIAL',
      }).itemType,
    ).toBe('RAW_MATERIAL');
    expect(
      categoryUpdateMessageSchema.parse({
        actor,
        categoryId,
        itemType: null,
      }).itemType,
    ).toBeNull();
  });
});
