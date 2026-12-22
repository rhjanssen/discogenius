export function normalizeCoverageTitle(title: string): string {
  return String(title || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[''`´]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

export function normalizeIsrcCode(value: string | null | undefined): string {
  return String(value || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** Rewrite a set of recording ids through the coverage-unit map. */
export function mapRecordingsToCoverageUnits(
  recordingIds: ReadonlySet<number> | readonly number[],
  unitByRecording: ReadonlyMap<number, number>,
): Set<number> {
  const result = new Set<number>();
  for (const recordingId of recordingIds) {
    result.add(unitByRecording.get(recordingId) ?? recordingId);
  }
  return result;
}

/** Parse Recordings.isrcs JSON text (or comma list) into normalized codes. */
export function parseRecordingIsrcs(raw: string | null | undefined): string[] {
  const text = String(raw || "").trim();
  if (!text || text === "[]" || text === "null") return [];
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) {
      return [...new Set(parsed.map((v) => normalizeIsrcCode(String(v))).filter(Boolean))];
    }
  } catch {
    // fall through
  }
  return [...new Set(text.split(/[;,/\s\0]+/).map(normalizeIsrcCode).filter(Boolean))];
}
