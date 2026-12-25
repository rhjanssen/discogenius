/**
 * Shared ranking for music-video ↔ album associations.
 *
 * Preferred order (Appears On, preferred placement, album associated-videos):
 *  1. Studio Album/EP/Single (no Live / Compilation secondary)
 *  2. Other non-live, non-compilation release groups
 *  3. Compilations (allowed, but never beat a real album on size alone)
 *  4. Live release groups
 * Then monitored/wanted, then largest track count, then title.
 */

/** Lower sorts first. */
export function videoAlbumAssociationKindRank(
  primaryType: string | null | undefined,
  secondaryTypes: string | null | undefined,
): number {
  const secondary = String(secondaryTypes || "").toLowerCase();
  if (secondary.includes('"live"')) return 3;
  if (secondary.includes('"compilation"')) return 2;
  const primary = String(primaryType || "").trim().toLowerCase();
  if (primary === "album" || primary === "ep" || primary === "single") return 0;
  return 1;
}

/**
 * SQL expression over Albums alias `a` → 0 studio … 3 live.
 * Keep in sync with {@link videoAlbumAssociationKindRank}.
 */
export const VIDEO_ALBUM_ASSOCIATION_KIND_SQL = `
  CASE
    WHEN LOWER(COALESCE(a.secondary_types, '')) LIKE '%"live"%' THEN 3
    WHEN LOWER(COALESCE(a.secondary_types, '')) LIKE '%"compilation"%' THEN 2
    WHEN LOWER(COALESCE(a.primary_type, '')) IN ('album', 'ep', 'single') THEN 0
    ELSE 1
  END
`.trim();

