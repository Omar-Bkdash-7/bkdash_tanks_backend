import {
  COSTS_READ_PERMISSION,
  decodeLedgerCursor,
  encodeLedgerCursor,
  type AvailabilityCheckMessage,
  type AvailabilityCheckResponse,
  type BalancesListMessage,
  type BalancesListResponse,
  type ContractItemType,
  type ContractMovementType,
  type ContractStockSourceType,
  type LedgerListMessage,
  type LedgerListResponse,
  type StockBalanceRow,
  type StockLedgerRow,
} from '@bkdash/contracts';
import { decimalOf } from '@bkdash/money';
import {
  DisabledItemImageStorage,
  type ItemImageStorage,
} from '../catalog/item-image.storage.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * The read side of the stock ledger (docs/tasks/m2.md M2.5,
 * docs/design/05-inventory.md):
 *
 * - balances with `available = onHand - reserved` (never stored),
 * - the item ledger with business-date, type and source filters,
 * - the advisory `inventory.availability.check` of 12-events.md.
 *
 * All three are raw SQL: `available` and `lowStock` compare two columns, which
 * Prisma's query builder cannot filter on, and a `COUNT` next to the page must
 * see the same predicate as the page itself.
 *
 * Cost visibility: the gateway forwards the caller's permission claims
 * (docs/design/04-auth.md — `costs:read` unlocks cost and margin fields in
 * every service). Without it the cost keys are ABSENT from the JSON, not null:
 * a client cannot tell a hidden cost from a stored zero.
 */

/** The escaped LIKE pattern of a search term. */
function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
}

interface BalanceSqlRow {
  item_id: string;
  sku: string;
  name: string;
  name_en: string | null;
  type: ContractItemType;
  unit_code: string;
  unit_name: string;
  image_key: string | null;
  on_hand: string;
  reserved: string;
  available: string;
  min_stock_level: string | null;
  low_stock: boolean;
  last_movement_at: Date | null;
  avg_cost_base: string;
  value_base: string;
}

interface LedgerSqlRow {
  id: string;
  item_id: string;
  sku: string;
  name: string;
  type: ContractMovementType;
  quantity: string;
  balance_after: string;
  source_type: ContractStockSourceType;
  source_id: string;
  source_line_id: string | null;
  reversal_of_id: string | null;
  business_date: string;
  occurred_at: Date;
  note: string | null;
  unit_cost_base: string;
  value_base: string;
  avg_cost_after: string;
}

interface AvailabilitySqlRow {
  item_id: string;
  sku: string;
  on_hand: string;
  reserved: string;
}

const BALANCE_FROM = `
  FROM items i
  JOIN units u ON u.code = i.unit_code
  LEFT JOIN stock_balances b ON b.item_id = i.id`;

const BALANCE_WHERE = `
 WHERE i.is_active
   AND ($1::text IS NULL
        OR i.name ILIKE $1 ESCAPE '\\'
        OR COALESCE(i.name_en, '') ILIKE $1 ESCAPE '\\'
        OR i.sku ILIKE $1 ESCAPE '\\')
   AND ($2::"ItemType" IS NULL OR i.type = $2::"ItemType")
   AND ($3::uuid IS NULL OR i.category_id = $3::uuid)
   AND (NOT $4::boolean
        OR (i.min_stock_level IS NOT NULL
            AND COALESCE(b.on_hand, 0) < i.min_stock_level))`;

const LEDGER_FROM = `
  FROM stock_movements m
  JOIN items i ON i.id = m.item_id`;

const LEDGER_WHERE = `
 WHERE ($1::uuid IS NULL OR m.item_id = $1::uuid)
   AND ($2::"MovementType" IS NULL OR m.type = $2::"MovementType")
   AND ($3::"StockSourceType" IS NULL OR m.source_type = $3::"StockSourceType")
   AND ($4::uuid IS NULL OR m.source_id = $4::uuid)
   AND ($5::date IS NULL OR m.business_date >= $5::date)
   AND ($6::date IS NULL OR m.business_date <= $6::date)`;

export class StockReadsService {
  private readonly prisma: PrismaService;
  private readonly storage: ItemImageStorage;

  constructor(options: { prisma: PrismaService; storage?: ItemImageStorage }) {
    this.prisma = options.prisma;
    this.storage = options.storage ?? new DisabledItemImageStorage();
  }

  private async imageUrlOf(imageKey: string | null): Promise<string | null> {
    if (imageKey === null) return null;
    try {
      return await this.storage.signedUrl(imageKey);
    } catch {
      return null;
    }
  }

  async listBalances(
    message: BalancesListMessage,
  ): Promise<BalancesListResponse> {
    const costsVisible = message.permissions.includes(COSTS_READ_PERMISSION);
    const search = message.search === undefined ? null : likePattern(message.search);
    const filters = [
      search,
      message.type ?? null,
      message.categoryId ?? null,
      message.lowStockOnly,
    ];

    const totals = await this.prisma.$queryRawUnsafe<Array<{ total: bigint }>>(
      `SELECT COUNT(*)::bigint AS total ${BALANCE_FROM} ${BALANCE_WHERE}`,
      ...filters,
    );
    const rows = await this.prisma.$queryRawUnsafe<BalanceSqlRow[]>(
      `SELECT i.id                AS item_id,
              i.sku,
              i.name,
              i.name_en,
              i.type::text        AS type,
              i.unit_code,
              u.name              AS unit_name,
              i.image_key,
              COALESCE(b.on_hand, 0)::text      AS on_hand,
              COALESCE(b.reserved, 0)::text     AS reserved,
              (COALESCE(b.on_hand, 0) - COALESCE(b.reserved, 0))::text AS available,
              i.min_stock_level::text           AS min_stock_level,
              (i.min_stock_level IS NOT NULL
               AND COALESCE(b.on_hand, 0) < i.min_stock_level) AS low_stock,
              b.last_movement_at,
              COALESCE(b.avg_cost_base, 0)::text AS avg_cost_base,
              COALESCE(b.value_base, 0)::text    AS value_base
         ${BALANCE_FROM}
         ${BALANCE_WHERE}
        ORDER BY i.name ASC, i.id ASC
        LIMIT $5 OFFSET $6`,
      ...filters,
      message.limit,
      message.offset,
    );

    const balances = await Promise.all(
      rows.map(async (row): Promise<StockBalanceRow> => {
        const imageUrl = await this.imageUrlOf(row.image_key);
        return {
          itemId: row.item_id,
          sku: row.sku,
          name: row.name,
          nameEn: row.name_en,
          type: row.type,
          unitCode: row.unit_code,
          unitName: row.unit_name,
          imageKey: row.image_key,
          imageUrl,
          onHand: decimalOf(row.on_hand).toString(),
          reserved: decimalOf(row.reserved).toString(),
          available: decimalOf(row.available).toString(),
          minStockLevel:
            row.min_stock_level === null
              ? null
              : decimalOf(row.min_stock_level).toString(),
          lowStock: row.low_stock,
          lastMovementAt:
            row.last_movement_at === null
              ? null
              : row.last_movement_at.toISOString(),
          ...(costsVisible
            ? {
                avgCostBase: decimalOf(row.avg_cost_base).toString(),
                valueBase: decimalOf(row.value_base).toString(),
              }
            : {}),
        };
      }),
    );

    return {
      ok: true,
      balances,
      total: Number(totals[0]?.total ?? 0),
      limit: message.limit,
      offset: message.offset,
      costsVisible,
    };
  }

  async listLedger(message: LedgerListMessage): Promise<LedgerListResponse> {
    const costsVisible = message.permissions.includes(COSTS_READ_PERMISSION);
    const filters = [
      message.itemId ?? null,
      message.type ?? null,
      message.sourceType ?? null,
      message.sourceId ?? null,
      message.from ?? null,
      message.to ?? null,
    ];
    const sort = message.sort ?? 'occurredAt_desc';
    const cursor =
      message.cursor === undefined ? null : decodeLedgerCursor(message.cursor);
    const descending = sort === 'occurredAt_desc';
    const comparison = descending ? '<' : '>';
    const order = descending ? 'DESC' : 'ASC';
    const cursorClause = `
   AND ($7::timestamptz IS NULL
        OR (m.occurred_at, m.id) ${comparison} ($7::timestamptz, $8::uuid))`;
    const offset = cursor === null ? message.offset : 0;

    const totals = await this.prisma.$queryRawUnsafe<Array<{ total: bigint }>>(
      `SELECT COUNT(*)::bigint AS total ${LEDGER_FROM} ${LEDGER_WHERE}`,
      ...filters,
    );
    const rows = await this.prisma.$queryRawUnsafe<LedgerSqlRow[]>(
      `SELECT m.id,
              m.item_id,
              i.sku,
              i.name,
              m.type::text          AS type,
              m.quantity::text      AS quantity,
              m.balance_after::text AS balance_after,
              m.source_type::text   AS source_type,
              m.source_id,
              m.source_line_id,
              m.reversal_of_id,
              to_char(m.business_date, 'YYYY-MM-DD') AS business_date,
              m.occurred_at,
              m.note,
              m.unit_cost_base::text AS unit_cost_base,
              m.value_base::text     AS value_base,
              m.avg_cost_after::text AS avg_cost_after
         ${LEDGER_FROM}
         ${LEDGER_WHERE}${cursorClause}
        ORDER BY m.occurred_at ${order}, m.id ${order}
        LIMIT $9 OFFSET $10`,
      ...filters,
      cursor?.occurredAt ?? null,
      cursor?.id ?? null,
      message.limit + 1,
      offset,
    );
    const page = rows.slice(0, message.limit);
    const last = page[page.length - 1];
    const nextCursor =
      rows.length > message.limit && last !== undefined
        ? encodeLedgerCursor(
            {
              occurredAt: last.occurred_at.toISOString(),
              movementId: last.id,
            },
            sort,
          )
        : null;

    return {
      ok: true,
      movements: page.map(
        (row): StockLedgerRow => ({
          movementId: row.id,
          itemId: row.item_id,
          sku: row.sku,
          name: row.name,
          type: row.type,
          quantity: decimalOf(row.quantity).toString(),
          balanceAfter: decimalOf(row.balance_after).toString(),
          sourceType: row.source_type,
          sourceId: row.source_id,
          sourceLineId: row.source_line_id,
          reversalOfId: row.reversal_of_id,
          businessDate: row.business_date,
          occurredAt: row.occurred_at.toISOString(),
          note: row.note,
          ...(costsVisible
            ? {
                unitCostBase: decimalOf(row.unit_cost_base).toString(),
                valueBase: decimalOf(row.value_base).toString(),
                avgCostAfter: decimalOf(row.avg_cost_after).toString(),
              }
            : {}),
        }),
      ),
      total: Number(totals[0]?.total ?? 0),
      limit: message.limit,
      offset: message.offset,
      nextCursor,
      costsVisible,
    };
  }

  /**
   * Advisory only (12-events.md): answers what `available` is now, and whether
   * it covers the request. The final decision belongs to inventory at
   * confirmation time, under the balance lock.
   */
  async checkAvailability(
    message: AvailabilityCheckMessage,
  ): Promise<AvailabilityCheckResponse> {
    const itemIds = [...new Set(message.lines.map((line) => line.itemId))];
    const rows = await this.prisma.$queryRawUnsafe<AvailabilitySqlRow[]>(
      `SELECT i.id AS item_id,
              i.sku,
              COALESCE(b.on_hand, 0)::text  AS on_hand,
              COALESCE(b.reserved, 0)::text AS reserved
         FROM items i
         LEFT JOIN stock_balances b ON b.item_id = i.id
        WHERE i.id = ANY($1::uuid[])`,
      itemIds,
    );
    const byId = new Map(rows.map((row) => [row.item_id, row]));
    const unknown = itemIds.filter((itemId) => !byId.has(itemId));
    if (unknown.length > 0) {
      return { ok: false, reason: 'unknown_item', itemIds: unknown };
    }

    const lines = message.lines.map((line) => {
      const row = byId.get(line.itemId)!;
      const onHand = decimalOf(row.on_hand);
      const reserved = decimalOf(row.reserved);
      const available = onHand.minus(reserved);
      const requested = decimalOf(line.quantity);
      return {
        itemId: line.itemId,
        sku: row.sku,
        onHand: onHand.toString(),
        reserved: reserved.toString(),
        available: available.toString(),
        requested: requested.toString(),
        sufficient: available.gte(requested),
      };
    });

    return {
      ok: true,
      lines,
      allSufficient: lines.every((line) => line.sufficient),
    };
  }
}
