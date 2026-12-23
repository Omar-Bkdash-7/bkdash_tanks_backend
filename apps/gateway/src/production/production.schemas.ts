import { z } from 'zod';
import {
  bomCreateMessageSchema,
  bomUpdateMessageSchema,
  businessDateSchema,
  equipmentCreateMessageSchema,
  equipmentUpdateMessageSchema,
  fuelCreateMessageSchema,
  fuelVoidMessageSchema,
  runCancelMessageSchema,
  runCompleteMessageSchema,
  runCreateMessageSchema,
  runReverseMessageSchema,
  runUpdateMessageSchema,
} from '@bkdash/contracts';

/**
 * The HTTP boundary schemas of the production routes (M3.7,
 * 07-production.md): the list queries, with the paging strings coerced, and
 * the bodies derived from the contract messages minus the fields the gateway
 * owns (the actor from the token, the id from the path).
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

/** `actor` is the gateway's, never the body's (the M2.11 convention). */
export const equipmentCreateBody = equipmentCreateMessageSchema.omit({ actor: true });
export const equipmentUpdateBody = equipmentUpdateMessageSchema.omit({
  actor: true,
  equipmentId: true,
});
export const bomCreateBody = bomCreateMessageSchema.omit({ actor: true });
export const bomUpdateBody = bomUpdateMessageSchema.omit({ actor: true, bomId: true });
export const runCreateBody = runCreateMessageSchema.omit({ actor: true });
export const runUpdateBody = runUpdateMessageSchema.omit({ actor: true, runId: true });
export const runCancelBody = runCancelMessageSchema.omit({ actor: true, runId: true });
export const runReverseBody = runReverseMessageSchema.omit({ actor: true, runId: true });
export const runCompleteBody = runCompleteMessageSchema.omit({ actor: true, runId: true });
export const fuelCreateBody = fuelCreateMessageSchema.omit({ actor: true });
export const fuelVoidBody = fuelVoidMessageSchema.omit({ actor: true, usageId: true });
