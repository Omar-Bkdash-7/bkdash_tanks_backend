/**
 * Shared encoding of the opaque keyset cursors the contracts expose. The
 * payload is a `|`-joined tuple of the sort key's parts in base64url; no part
 * contains a `|` (timestamps, dates, decimals and uuids never do).
 */
export function encodeCursor(parts: readonly string[]): string {
  return Buffer.from(parts.join('|'), 'utf8').toString('base64url');
}

/** The cursor's parts, or `null` when it is not base64url text. */
export function decodeCursor(cursor: string): string[] | null {
  try {
    return Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  } catch {
    return null;
  }
}
