import type { z } from 'zod';

/**
 * A `.superRefine` callback that runs the contract message schema over a
 * value the HTTP layer already coerced.
 *
 * A query string carries strings, while the broker payload carries typed
 * numbers and booleans: the HTTP schema coerces them, then checks the result
 * against the contract message so cross-field rules (date windows, cursors,
 * sort + offset) exist in ONE place, in `@bkdash/contracts`. Every issue is
 * copied with its path, so the 400 names the field instead of the object.
 */
export function checkedAgainstMessage(
  message: z.ZodType,
): (value: unknown, context: z.RefinementCtx) => void {
  return (value, context) => {
    const verdict = message.safeParse(value);
    if (verdict.success) return;
    for (const issue of verdict.error.issues) {
      context.addIssue({
        code: 'custom',
        message: issue.message,
        path: issue.path,
      });
    }
  };
}
