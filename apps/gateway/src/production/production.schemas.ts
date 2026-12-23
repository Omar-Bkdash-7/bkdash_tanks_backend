import { z } from 'zod';
import { businessDateSchema } from '@bkdash/contracts';

/**
 * The HTTP list-query schemas of the production routes (M3.7,
 * 07-production.md), with the paging strings coerced. The request bodies stay
 * next to their controller: the OpenAPI generator reads each body schema from
 * the controller file that pipes it.
 */

export const idParam = z.uuid();
const bool = z.enum(['true', 'false']).transform((value) => value === 'true');
const listQuery = {
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
};

export const equipmentListQuery = z
  .object({
    search: z.string().trim().min(1).max(120).optional(),
    type: z.enum(['MACHINE', 'GENERATOR', 'MOLD', 'VEHICLE', 'OTHER']).optional(),
    status: z.enum(['ACTIVE', 'MAINTENANCE', 'RETIRED']).optional(),
    includeRetired: bool.optional(),
    ...listQuery,
  })
  .strict();

export const bomListQuery = z
  .object({
    itemId: z.uuid().optional(),
    status: z.enum(['DRAFT', 'ACTIVE', 'ARCHIVED']).optional(),
    ...listQuery,
  })
  .strict();

export const runsListQuery = z
  .object({
    status: z.enum(['PLANNED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED', 'REVERSED']).optional(),
    inventoryStatus: z.enum(['NOT_REQUIRED', 'PENDING', 'APPLIED', 'FAILED']).optional(),
    equipmentId: z.uuid().optional(),
    from: businessDateSchema.optional(),
    to: businessDateSchema.optional(),
    ...listQuery,
  })
  .strict();

export const fuelListQuery = z
  .object({
    equipmentId: z.uuid().optional(),
    runId: z.uuid().optional(),
    status: z.enum(['CONFIRMED', 'VOIDED']).optional(),
    inventoryStatus: z.enum(['NOT_REQUIRED', 'PENDING', 'APPLIED', 'FAILED']).optional(),
    from: businessDateSchema.optional(),
    to: businessDateSchema.optional(),
    ...listQuery,
  })
  .strict();
