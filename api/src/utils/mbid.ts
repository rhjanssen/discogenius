const MUSICBRAINZ_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isMusicBrainzMbid(value: string | number | null | undefined): boolean {
  return MUSICBRAINZ_ID.test(String(value ?? "").trim());
}
