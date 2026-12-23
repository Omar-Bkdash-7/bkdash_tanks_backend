import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { checkedAgainstMessage } from './message-schema.js';

const message = z
  .object({
    from: z.iso.date(),
    to: z.iso.date(),
  })
  .strict()
  .refine((value) => value.from <= value.to, {
    message: 'from must not be after to',
    path: ['from'],
  });

describe('checkedAgainstMessage', () => {
  it('accepts a value the contract message accepts', () => {
    const schema = z
      .object({ from: z.string(), to: z.string() })
      .strict()
      .superRefine(checkedAgainstMessage(message));

    expect(schema.safeParse({ from: '2026-04-01', to: '2026-04-30' }).success).toBe(true);
  });

  it('copies the message issue, its message and its field path', () => {
    const schema = z
      .object({ from: z.string(), to: z.string() })
      .strict()
      .superRefine(checkedAgainstMessage(message));

    const refused = schema.safeParse({ from: '2026-04-30', to: '2026-04-01' });
    expect(refused.success).toBe(false);
    if (refused.success) return;
    expect(refused.error.issues[0]?.path).toEqual(['from']);
    expect(refused.error.issues[0]?.message).toBe('from must not be after to');
  });
});
