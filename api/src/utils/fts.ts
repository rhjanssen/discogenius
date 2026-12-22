/** FTS5 query that needs every word, the last characters of each word optional. */
export function toFtsPrefixQuery(value: string): string | null {
  const tokens = value.normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? [];
  if (tokens.length === 0) return null;
  return tokens.slice(0, 8).map((token) => `"${token}"*`).join(" AND ");
}
