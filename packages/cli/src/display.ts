/**
 * Text from the API or a file name, as shown to a person in a table or a
 * prompt.
 */

/**
 * A string as shown to a person. Control characters (C0, DEL, C1), format
 * characters such as a bidirectional override, and the line and paragraph
 * separators become visible escapes (`\xNN`, or `\u{…}` above 0xFF), so a name
 * cannot add lines, move the cursor or reorder itself in a table or a prompt.
 * A literal backslash is doubled, so it never reads as one of those escapes.
 * The value sent to the API is never changed.
 */
export function displayText(name: string): string {
  return name.replace(/[\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) => {
    if (c === '\\') return '\\\\';
    const cp = c.codePointAt(0) ?? 0;
    return cp <= 0xff ? `\\x${cp.toString(16).padStart(2, '0')}` : `\\u{${cp.toString(16)}}`;
  });
}
