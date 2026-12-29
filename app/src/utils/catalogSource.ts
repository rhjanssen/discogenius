import type { CatalogSourceValue } from "@contracts/config";

export const CATALOG_SOURCE_OPTIONS = [
  {
    value: "servarr",
    label: "MusicBrainz metadata through Servarr",
    description: "Hosted mirror; works right away.",
  },
  {
    value: "musicbrainz",
    label: "Local MusicBrainz database",
    description: "Self-hosted mirror; exact ISRC and barcode matching.",
  },
] as const satisfies ReadonlyArray<{
  value: CatalogSourceValue;
  label: string;
  description: string;
}>;

export function catalogSourceLabel(source: CatalogSourceValue | null | undefined): string {
  return CATALOG_SOURCE_OPTIONS.find((option) => option.value === source)?.label
    ?? CATALOG_SOURCE_OPTIONS[0].label;
}
