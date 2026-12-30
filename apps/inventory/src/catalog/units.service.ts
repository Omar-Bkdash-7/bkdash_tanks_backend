import type {
  ContractItemType,
  UnitCreateMessage,
  UnitCreateResponse,
  UnitSnapshot,
  UnitUpdateMessage,
  UnitUpdateResponse,
  UnitsListResponse,
} from '@bkdash/contracts';
import type { ItemType, UnitKind } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';

type UnitRow = {
  code: string;
  name: string;
  nameEn: string | null;
  kind: UnitKind;
  itemTypes: ItemType[];
};

const ITEM_TYPE_ORDER: readonly ContractItemType[] = [
  'RAW_MATERIAL',
  'CONSUMABLE',
  'FINISHED_GOOD',
  'TRADED_GOOD',
];

/** Unique item types in the canonical order of the item form. */
function normalizeItemTypes(types: readonly ContractItemType[]): ItemType[] {
  return ITEM_TYPE_ORDER.filter((type) => types.includes(type));
}

function toUnitSnapshot(row: UnitRow): UnitSnapshot {
  return {
    code: row.code,
    name: row.name,
    nameEn: row.nameEn,
    kind: row.kind,
    itemTypes: row.itemTypes,
  };
}

/**
 * The measurement units the catalogue is based on (05-inventory.md). Items
 * name one, and a go-live import checks its unit column against this list
 * before it writes anything. An admin with `inventory:adjust` can add a unit
 * and set which item types it appears for; a unit's code is immutable because
 * items reference it.
 */
export class UnitsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(): Promise<UnitsListResponse> {
    const rows = await this.prisma.unit.findMany({ orderBy: { code: 'asc' } });
    return { ok: true, units: rows.map(toUnitSnapshot) };
  }

  async create(message: UnitCreateMessage): Promise<UnitCreateResponse> {
    const existing = await this.prisma.unit.findUnique({
      where: { code: message.code },
      select: { code: true },
    });
    if (existing !== null) {
      return { ok: false, reason: 'duplicate_code' };
    }
    try {
      const row = await this.prisma.unit.create({
        data: {
          code: message.code,
          name: message.name,
          ...(message.nameEn === undefined ? {} : { nameEn: message.nameEn }),
          kind: message.kind,
          itemTypes: normalizeItemTypes(message.itemTypes ?? []),
        },
      });
      return { ok: true, unit: toUnitSnapshot(row) };
    } catch (error) {
      // Two admins creating the same code race past the check above; the
      // unique index turns the loser's insert into a P2002 duplicate_code.
      if ((error as { code?: unknown }).code === 'P2002') {
        return { ok: false, reason: 'duplicate_code' };
      }
      throw error;
    }
  }

  async update(message: UnitUpdateMessage): Promise<UnitUpdateResponse> {
    const existing = await this.prisma.unit.findUnique({
      where: { code: message.code },
      select: { code: true },
    });
    if (existing === null) {
      return { ok: false, reason: 'not_found' };
    }
    const row = await this.prisma.unit.update({
      where: { code: message.code },
      data: {
        ...(message.name === undefined ? {} : { name: message.name }),
        ...(message.nameEn === undefined ? {} : { nameEn: message.nameEn }),
        ...(message.kind === undefined ? {} : { kind: message.kind }),
        ...(message.itemTypes === undefined
          ? {}
          : { itemTypes: normalizeItemTypes(message.itemTypes) }),
      },
    });
    return { ok: true, unit: toUnitSnapshot(row) };
  }
}
