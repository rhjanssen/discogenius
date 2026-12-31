/**
 * When two MusicBrainz Recordings satisfy the same library-coverage requirement.
 *
 * The default is the conservative one: **one Recording is one coverage unit**.
 * Two Recording MBIDs share a unit only when evidence shows they are duplicate
 * catalogue representations of the *same actual performance*. Getting this
 * wrong is not symmetric — a missed merge costs a duplicate download, a false
 * merge silently deletes a wanted performance from the discography — so every
 * rule here fails closed.
 *
 * What this is not:
 *
 *  - It is not provider matching. A provider Track accepted against several
 *    incompatible Recordings is an ambiguity in the match data, not proof that
 *    those Recordings are one performance, so it is not an input here.
 *  - An album is evidence. The same title by the same artist on two editions of
 *    one album is one song, even when a fade or a remaster makes it run some
 *    seconds longer and MusicBrainz gives each pressing its own Recording. Two
 *    Recordings that sit together on one edition are the exception: there the
 *    album itself says they differ.
 *  - It is not unrestricted transitive closure. A≈B and B≈C only merge A and C
 *    when A and C are themselves compatible, so one bad edge cannot weld a
 *    component together. Edges are admitted strongest-first, and an edge that
 *    would make its component internally inconsistent is rejected and recorded
 *    rather than silently applied.
 *
 * The qualifier vocabulary below is an *incompatibility guard*, not positive
 * proof of identity: "(live)" tells us two Recordings are different, never that
 * two Recordings are the same.
 */

/** Recording facts this resolver reasons over. All optional beyond identity. */
export interface CoverageRecording {
  recordingId: number;
  title: string;
  /** What its tracks are called: a recording "Song (Cherry)" can be the track "Song / Cherry". */
  trackTitles?: readonly string[];
  lengthMs: number | null;
  /** Normalized on the way in; may come from the catalogue or provider evidence. */
  isrcs?: readonly string[];
  /** MusicBrainz disambiguation — carries version markers titles sometimes omit. */
  disambiguation?: string | null;
  /**
   * Lengths this Recording actually appears at on the Tracks being curated.
   *
   * A Recording carries one `length`, but MusicBrainz reuses a Recording across
   * releases where it runs to different lengths, and that single number then
   * describes only one of them. Bastille's "Survivin'" is stamped 3:10 — its
   * studio single — while every Track of it on MTV Unplugged is 4:07 and all
   * four providers agree on 4:07. Comparing the stamped length alone therefore
   * read the album's own track as a different performance.
   *
   * Coverage is a question about the Tracks being curated, so the lengths those
   * Tracks are actually at are the evidence. Empty means "no observation", and
   * the stamped length stands alone.
   */
  observedLengthsMs?: readonly number[];
  /**
   * Recording ids this row is *known* to be the same catalogue entity as —
   * MusicBrainz merges, or Servarr's `oldRecordingIds`. Exact identity, not a
   * similarity judgement.
   */
  aliasRecordingIds?: readonly number[];
  /** Everybody the recording is credited to. */
  artists?: readonly string[];
  editionIds?: readonly number[];
  /** Albums it is on. A single is left out: its editions differ by their edits. */
  albumIds?: readonly number[];
  /** Album, disc and track number together, for the same albums. */
  albumPlaces?: readonly string[];
  /** The first of these that applies to one of its albums, EPs and singles. */
  foundOn?: "own release" | "live album" | "compilation";
}

/** Strongest first. Ordering is what makes admission deterministic. */
export type CoverageEvidenceKind = "recording_identity" | "isrc" | "title_duration";

const EVIDENCE_RANK: Record<CoverageEvidenceKind, number> = {
  recording_identity: 0,
  isrc: 1,
  title_duration: 2,
};

export type CoverageRejectionReason =
  | "title_mismatch"
  | "artist_mismatch"
  | "version_mismatch"
  | "duration_mismatch"
  | "component_conflict";

export interface CoverageRejection {
  left: number;
  right: number;
  kind: CoverageEvidenceKind;
  reason: CoverageRejectionReason;
}

export interface CoverageOptions {
  /** A shorter version that is only on a single counts as the song on the album. */
  singleVersionsAreDuplicates?: boolean;
  /**
   * For deciding about files. Where the catalogue leaves a doubt (a length that
   * nobody filled in, another artist, mono without a stereo twin), curation may
   * take two recordings for one song; a file may not be deleted for that.
   */
  unsureIsDifferent?: boolean;
  /** With `unsureIsDifferent`: still count a hit on a compilation, or one place on an album, as one song, like curation. */
  sameSongAcrossReleases?: boolean;
}

/** A kind of version somebody can leave out of the library. */
export type VersionKind = "live" | "demo" | "remix";
const VERSION_KINDS: Record<VersionKind, readonly string[]> = {
  live: ["live", "unplugged"],
  demo: ["demo"],
  remix: ["remix", "rmx"],
};

export interface CoverageUnitResolution {
  /** Recording id → stable unit id (the lowest recording id in its class). */
  unitByRecording: Map<number, number>;
  /** Edges refused, with why — this is the explanation surface. */
  rejections: CoverageRejection[];
  /** Units of which every recording is such a version. */
  unitsOfKind: Record<VersionKind, ReadonlySet<number>>;
}

/**
 * Occasion markers: *when and where* a performance happened, as opposed to what
 * was done to the audio. Two names for one event, and MusicBrainz uses both —
 * an MTV Unplugged set is a live set, so the title "Survivin' – MTV Unplugged
 * 2021" and the comment "live, 2021-11-16: Porchester Hall, London, UK"
 * describe the same occasion twice.
 *
 * They still veto a merge normally. They only stop vetoing when the two
 * Recordings' comments name the *identical* occasion, which is when the
 * disagreement is provably about wording rather than about the recording — see
 * `sameStatedOccasion`.
 */
const OCCASION_QUALIFIERS = new Set(["live", "unplugged", "session", "sessions"]);

/**
 * Qualifiers that change the performance. Two Recordings that disagree on any
 * of these are different performances regardless of what else matches.
 */
const PERFORMANCE_QUALIFIERS = [
  "live", "acoustic", "unplugged", "remix", "rmx", "radio edit", "radio version",
  "extended", "instrumental", "demo", "alternate take", "alternate version",
  "alternative version", "re recorded", "rerecorded", "re recording", "taylors version",
  "session", "sessions", "reprise", "a cappella", "acapella", "karaoke", "dub",
  "edit", "mix", "orchestral", "symphonic", "piano version", "single version",
  "workout mix", "commentary", "interlude", "intro", "outro", "cover",
  "vocal only", "vocals only", "lead vocal", "vocal take", "no vocals", "backing track", "backing vocals", "background vocals",
  "alternative vocal", "alternate vocal",
  "rehearsal", "outtake", "alternate edit", "fast version", "slow version", "early version",
  "sped up", "slowed", "stripped", "voice memo", "documentary", "undubbed",
  // Corpus-frequency additions (MusicBrainz recording comments): a video of a
  // song is not the song, and a re-recording is a new performance entirely.
  "music video", "official music video", "video", "pv", "full length",
] as const;

/**
 * Channel/mix formats: the same performance rendered for different speakers.
 *
 * A Dolby Atmos mix of a song is that song, so the Library wants it once — the
 * Stereo and Spatial libraries are two places to put one wanted song, not two
 * songs. Acquisition still keeps them apart, because sourcing is anchored on
 * exact Recording identity and a spatial-labelled Edition will not accept a
 * stereo plan (see rendition-policy.ts).
 *
 * Normalised spellings, so "5.1 mix" appears here as "5 1 mix". Frequencies are
 * from the full MusicBrainz corpus.
 */
const MIX_FORMAT_QUALIFIERS = [
  "dolby atmos mix", "dolby atmos", "atmos mix", "atmos",   // 11806 / 395 / 9
  "360 reality audio mix", "360 reality audio",             // 1411
  "5 1 mix", "5 1 surround mix", "5 1 surround sound", "5 1 audio", // 2737 / 229
  "7 1 mix", "quadraphonic mix", "quadraphonic",            // 193 / 361
  "quad mix", "surround mix", "surround sound", "surround",
  "binaural", "ambisonic", "auro 3d",
] as const;

/**
 * Qualifiers that describe packaging or mastering rather than the performance.
 * Two Recordings may still be one performance across these — clean/explicit
 * twins are the case this exists for.
 */
const NEUTRAL_QUALIFIERS = new Set([
  "remaster", "remastered", "remasterd", "mono", "stereo", "explicit", "clean",
  "album version", "original", "original version", "original mix", "bonus track",
  "deluxe", "digital", "single", "edit version",
  ...MIX_FORMAT_QUALIFIERS,
]);

/** How a title says it is the shorter version made for a single. */
const SINGLE_VERSION_QUALIFIERS = new Set(["edit", "radio edit", "radio version", "single version"]);

/** Words that only say how long a version is. "mix" belongs to them in "extended mix". */
const LENGTH_QUALIFIERS = new Set([...SINGLE_VERSION_QUALIFIERS, "extended", "full length"]);

/** `Title (live at X) [remix]` → base `title`, qualifiers `live`, `remix`. */
export interface RecordingVersion {
  baseTitle: string;
  qualifiers: Set<string>;
}

/**
 * Catalogues mask profanity inconsistently — "Fuck Me Pumps", "F--- Me Pumps"
 * and "F*** Me Pumps" are one song written three ways. Masking runs are kept as
 * a `#` per hidden character so a masked token can still be matched against its
 * unmasked spelling by length and visible letters, instead of collapsing to a
 * bare "f" that looks like a different word.
 */
function normalizeText(value: string): string {
  return String(value || "")
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[\p{Quotation_Mark}\p{Sk}'`]/gu, "")
    .replace(/&/g, " and ")
    // Masking, not ordinary punctuation. `*` and `_` never occur inside a real
    // word, so one is enough; a hyphen does, so it only counts as masking in a
    // run. Treating a single hyphen as a mask turned "re-recording" into
    // "re#recording" and stopped it being recognised as a distinct performance
    // — and would have done the same to every hyphenated title.
    .replace(/([a-z0-9])([*_]+|-{2,})(?=[a-z0-9\s]|$)/g, (_m, head: string, mask: string) =>
      `${head}${"#".repeat(mask.length)}`)
    .replace(/[^a-z0-9#]+/g, " ")
    .trim()
    .replace(/\s+/g, " ")
    .replace(/\brock ?(?:and|n) ?roll\b/g, "rock and roll");
}

/** A masked token matches its unmasked spelling: same length, visible letters agree. */
function tokensMatch(left: string, right: string): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  let sawMask = false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (a === b) continue;
    if (a === "#" || b === "#") { sawMask = true; continue; }
    return false;
  }
  return sawMask;
}

/** Two normalized titles naming the same work, tolerating masked profanity. */
export function titlesMatch(left: string, right: string): boolean {
  if (left === right) return true;
  const leftTokens = left.split(" ");
  const rightTokens = right.split(" ");
  if (leftTokens.length !== rightTokens.length) return false;
  return leftTokens.every((token, index) => tokensMatch(token, rightTokens[index]));
}

/**
 * Candidate-pairing key: the shape of the title, not its letters.
 *
 * Masking preserves length by construction, so "fuck me pumps" and
 * "f### me pumps" share the shape `3:4,2,5` and meet as candidates. Keying on
 * the letters would put them in different buckets and they would never be
 * compared. The bucket only proposes pairs — `factsCompatible` still decides,
 * so a same-shape but unrelated title is rejected there.
 */
function titleBucketKey(title: string): string {
  const tokens = title.split(" ");
  return `${tokens.length}:${tokens.map((token) => token.length).join(",")}`;
}

/** "original stereo studio mix", "mono album mix": the record as it was released, not a remix of it. */
const RELEASED_MIX = / ((?:(?:original|studio|album|lp|us|uk|stereo|mono) )+)mix(?= )/g;
/** "2017 stereo remix", "2022 mix": somebody mixed the tapes again that year. */
const NEW_MIX = / ((?:19|20)\d\d) ((?:(?:new|stereo|mono|studio|album) )*)(?:re ?)?mix(?= )/g;
const TAKE = / takes? (\d+(?: (?:and )?\d+)*)(?= )/g;

/** Qualifier tokens present in one already-normalized fragment. */
function qualifiersIn(fragment: string): string[] {
  const found: string[] = [];
  // Channel formats are consumed first and longest-first, so "dolby atmos mix"
  // wins over the bare "mix" inside it — a format difference must not read as a
  // remix. Each match is then *removed* from the fragment rather than returned,
  // because a comment carries independent attributes and the format is only one
  // of them: "live, 5.1 mix" is a live performance in surround, and returning
  // early on the format loses the `live` that makes it a different performance.
  // 1,261 corpus recordings carry both.
  // The surrounding spaces keep "edit" from matching inside "editorial".
  let rest = ` ${fragment} `;
  for (const qualifier of MIX_FORMAT_QUALIFIERS) {
    if (!rest.includes(` ${qualifier} `)) continue;
    found.push(qualifier);
    rest = rest.split(` ${qualifier} `).join(" ");
  }
  rest = rest
    .replace(NEW_MIX, (_match, year: string, words: string) => {
      found.push(`mix ${year}`);
      return ` ${words.trim()}`;
    })
    .replace(RELEASED_MIX, " $1")
    .replace(TAKE, (_match, numbers: string) => {
      found.push(`take ${numbers}`);
      return "";
    });
  for (const qualifier of [...PERFORMANCE_QUALIFIERS, ...NEUTRAL_QUALIFIERS]) {
    if (rest.includes(` ${qualifier} `)) found.push(qualifier);
  }
  return found;
}

/**
 * Split a Recording title (plus disambiguation) into the work and the version
 * markers attached to it.
 *
 * Only bracketed segments and a trailing ` - marker` are treated as version
 * markers; a song genuinely called "Live and Let Die" keeps its title intact.
 */
export function classifyRecordingVersion(
  title: string,
  disambiguation?: string | null,
): RecordingVersion {
  const { base, segments } = splitVersionSegments(title, disambiguation);
  const qualifiers = new Set(segments.flatMap(qualifiersIn));
  // "Pompeii live from Studio Brussel" says it without brackets. "Who Wants to Live Forever" and "Cover Me" say nothing.
  if (/ live (?:at|from|version)(?= )/.test(` ${base} `)) qualifiers.add("live");
  return { baseTitle: base, qualifiers };
}

/** Another performance, whatever its length. An "edit" or "mix" on one release can be the plain song on the next. */
const OTHER_PERFORMANCES = new Set([
  ...OCCASION_QUALIFIERS, "acoustic", "demo", "instrumental", "rehearsal", "outtake", "alternate take", "a cappella",
]);

export function namesOtherPerformance(title: string): boolean {
  return [...classifyRecordingVersion(title).qualifiers].some((qualifier) => OTHER_PERFORMANCES.has(qualifier));
}

/** "Live in the 50's", "The Lost Sessions". */
export function albumNamesOtherPerformance(title: string): boolean {
  return qualifiersIn(normalizeText(title)).some((qualifier) => OTHER_PERFORMANCES.has(qualifier));
}

/**
 * The title that says which version a recording is. MusicBrainz editors often
 * write "(live at the Royal Albert Hall)" on the tracks only, so where the
 * recording says nothing and all of its tracks do, theirs counts. Nobody writes
 * "(rerecorded)" by mistake, so one track is enough for that.
 */
export function titleWithVersion(title: string, disambiguation: string | null, trackTitles: readonly string[]): string {
  const own = classifyRecordingVersion(title, disambiguation);
  if (disambiguation || own.qualifiers.size > 0 || trackTitles.length === 0) return title;
  const rerecorded = trackTitles.find((trackTitle) => [...classifyRecordingVersion(trackTitle).qualifiers].some((qualifier) => /^re ?record/.test(qualifier)));
  if (rerecorded) return rerecorded;
  const allSay = trackTitles.every((trackTitle) =>
    titlesMatch(classifyRecordingVersion(trackTitle).baseTitle, own.baseTitle) && namesOtherPerformance(trackTitle));
  return allSay ? trackTitles.reduce((longest, other) => (other.length > longest.length ? other : longest)) : title;
}

/** The normalized title, and everything that is said about the version next to it. */
function splitVersionSegments(title: string, disambiguation?: string | null): { base: string; segments: string[] } {
  const raw = String(title || "");
  const segments: string[] = [];
  const withoutBrackets = raw.replace(/[([{][^)\]}]*[)\]}]/g, (match) => {
    segments.push(match.slice(1, -1));
    return " ";
  });

  // `Song - Live at Wembley` / `Song – 2011 Remaster`
  const dashSplit = withoutBrackets.split(/\s[-–—]\s/);
  if (dashSplit.length > 1) segments.push(...dashSplit.slice(1));
  if (disambiguation) segments.push(String(disambiguation));
  // A "clean edit" is not shorter: words were taken out.
  return { base: normalizeText(dashSplit[0]), segments: segments.map((segment) => normalizeText(segment).replace(/\bclean edit\b/, "clean")) };
}

/**
 * When and where a recording was made, as its title and comment state it.
 *
 * MusicBrainz tells concerts apart in the comment only: "live, 1977-05-12" and
 * "live, 1986-07-27: Népstadion, Budapest" have one title, and often one length.
 */
interface StatedOccasion {
  /** `YYYY`, `YYYY-MM` or `YYYY-MM-DD`. */
  dates: string[];
  /** Two shows on one day: "evening show", "show 1". */
  shows: string[];
  /** What is left: the hall, the city, the name of the session. */
  words: Set<string>;
  /** Somebody's mix: "Eelke Kleijn Day mix". There every word counts. */
  isMix: boolean;
}

const REISSUE_YEAR = new RegExp(
  " (?:19|20)\\d\\d(?= (?:(?:digital|digitally|stereo|mono|new|studio|album) )*(?:re ?)?(?:mix|master(?:ed|ing)?|version|edition|edit|issue) )"
  + "|( (?:re ?)?(?:mix|master|mastered)(?: in)?) (?:19|20)\\d\\d(?= )", "g");
const DATE = / ((?:19|20)\d\d)(?: (0[1-9]|1[0-2])(?: (0[1-9]|[12]\d|3[01]))?)?(?= )/g;
const SHOW = / (?:(early|late|afternoon|evening|matinee|first|second|third|1st|2nd|3rd) (?:show|set|concert)|(?:show|set) (\d))(?= )/g;
const VENUE = / (?:stadium|arena|coliseum|hall|theatre|theater|auditorium|festival|ballroom|fillmore|show|concert)(?= )/;
/** A date next to one of these is the date of studio work, not of a concert. */
const STUDIO_WORK = / (?:studios?|takes?|outtakes?|demos?|rehearsals?|sessions?|recorded|mix|master|karaoke|video|overdubs?)(?= )/;
const GUEST_CREDIT = /^(?:feat|ft|featuring) /;
/** MusicBrainz marks mix-CD appearances with boilerplate like `part of "ASOT 2024" DJ-mix`. */
const DJ_MIX_PART = /\bpart of .+? dj ?mix\b/g;
const SAYS_NOTHING = new Set((
  "a an and at by for from in of on or the to with uk us usa part source version album single original studio stereo mono "
  + "master mastered mastering remaster remastered remastering digital digitally live recorded recording recordings take takes mix remix edit "
  + "bonus track deluxe explicit clean edited international full normal standard regular main default lp ep cd inch short shorter shortened long longer official show set concert"
).split(" "));

function statedOccasionOf(segments: readonly string[]): { occasion: StatedOccasion; isConcert: boolean; isNamedVersion: boolean } {
  const withoutBoilerplate = segments
    .filter((segment) => !GUEST_CREDIT.test(segment))
    .map((segment) => segment.replace(DJ_MIX_PART, " ").trim())
    .filter(Boolean);
  const text = MIX_FORMAT_QUALIFIERS.reduce(
    (rest: string, format) => rest.replaceAll(` ${format} `, "  "),
    ` ${withoutBoilerplate.join("  ")} `,
  ).replace(REISSUE_YEAR, "$1");
  const dates = [...text.matchAll(DATE)].map(([, ...parts]) => parts.filter(Boolean).join("-"));
  const shows = [...text.matchAll(SHOW)].map(([, name, number]) => name ?? number);
  const words = new Set(text.replace(SHOW, "").split(" ").filter((word) => /[a-z]/.test(word) && !SAYS_NOTHING.has(word)));
  const isConcert = !STUDIO_WORK.test(text) && (dates.some((date) => date.length > 4) || (dates.length > 0 && VENUE.test(text)));
  return {
    occasion: { dates, shows, words, isMix: / (?:mix|remix|rmx|dub|edit)(?= )/.test(text) },
    isConcert,
    isNamedVersion: words.size > 0 && / version(?= )/.test(text),
  };
}

const overlaps = (left: readonly string[], right: readonly string[], same: (a: string, b: string) => boolean) =>
  left.length === 0 || right.length === 0 || left.some((a) => right.some((b) => same(a, b)));

/** Two statements that cannot be about one performance. Saying nothing contradicts nothing. */
function occasionsConflict(left: StatedOccasion, right: StatedOccasion): boolean {
  if (!overlaps(left.dates, right.dates, (a, b) => a.startsWith(b) || b.startsWith(a))) return true;
  if (!overlaps(left.shows, right.shows, (a, b) => a === b)) return true;
  const sameDay = left.dates.some((date) => date.length === 10 && right.dates.includes(date));
  if (sameDay || left.words.size === 0 || right.words.size === 0) return false;
  const shared = [...left.words].filter((word) => right.words.has(word)).length;
  return shared < Math.min(left.words.size, right.words.size) / (left.isMix && right.isMix ? 1 : 2);
}

/** Performance-affecting qualifiers only — the set that must agree. */
function performanceQualifiers(version: RecordingVersion): Set<string> {
  const result = new Set<string>();
  for (const qualifier of version.qualifiers) {
    if (!NEUTRAL_QUALIFIERS.has(qualifier)) result.add(qualifier);
  }
  return result;
}

/** ≤2s or ≤2% apart counts as the same performance length. */
export function durationsCompatible(
  leftMs: number | null | undefined,
  rightMs: number | null | undefined,
): boolean {
  if (leftMs == null || rightMs == null) return true; // unknown is not a conflict
  const left = Math.round(Number(leftMs));
  const right = Math.round(Number(rightMs));
  if (!Number.isFinite(left) || !Number.isFinite(right) || left <= 0 || right <= 0) return true;
  const diff = Math.abs(left - right);
  return diff <= 2000 || diff / Math.max(left, right) <= 0.02;
}

export function normalizeIsrc(value: string | null | undefined): string {
  return String(value || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
}

type CompatibilityVerdict =
  | { compatible: true }
  | { compatible: false; reason: CoverageRejectionReason };

/**
 * Version facts derived once per Recording. Classification is regex-heavy and
 * the resolver compares the same recordings many times.
 */
interface RecordingFacts {
  recording: CoverageRecording;
  baseTitle: string;
  trackTitles: string[];
  /** Performance-affecting qualifiers, sorted and joined for O(1) comparison. */
  versionKey: string;
  /** Null when neither is stated. */
  channels: "mono" | "stereo" | null;
  /** One per recording these facts stand for. */
  occasions: StatedOccasion[];
  artists: string[];
  unsureIsDifferent: boolean;
  sameSongAcrossReleases: boolean;
}

function recordingFacts(recording: CoverageRecording, options: CoverageOptions = {}): RecordingFacts {
  const version = classifyRecordingVersion(recording.title, recording.disambiguation);
  const { occasion, isConcert, isNamedVersion } = statedOccasionOf(splitVersionSegments(recording.title, recording.disambiguation).segments);
  const performance = performanceQualifiers(version);
  if (isConcert) performance.add("live");
  if (isNamedVersion && performance.size === 0) performance.add("version");
  // "mono/rechannelled stereo" is one recording that was sold as both.
  const [mono, stereo] = [version.qualifiers.has("mono"), version.qualifiers.has("stereo")];
  return {
    recording,
    baseTitle: version.baseTitle,
    trackTitles: [...new Set((recording.trackTitles ?? []).map(normalizeText).filter(Boolean))],
    versionKey: [...performance].sort().join(","),
    channels: mono === stereo ? null : mono ? "mono" : "stereo",
    occasions: [occasion],
    artists: (recording.artists ?? []).map(normalizeText).filter(Boolean),
    unsureIsDifferent: options.unsureIsDifferent === true,
    sameSongAcrossReleases: options.sameSongAcrossReleases ?? !options.unsureIsDifferent,
  };
}

/**
 * The performance a Recording's comment names, with mix formats removed.
 *
 * MusicBrainz comments state the occasion precisely — "live, 2021-11-16:
 * Porchester Hall, London, UK" — and an Atmos remix of that performance repeats
 * it verbatim with the format prepended. Two identical non-empty statements are
 * two statements about one performance.
 */
function statedOccasion(recording: CoverageRecording): string {
  let text = normalizeText(String(recording.disambiguation || ""));
  if (!text) return "";
  for (const qualifier of MIX_FORMAT_QUALIFIERS) {
    text = text.replace(new RegExp(`(^| )${qualifier}( |$)`, "g"), " ");
  }
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Do both Recordings name the same occasion, specifically enough to be
 * evidence? A bare "live" is not: every live track says that. A comment
 * carrying a date or venue identifies one performance.
 */
function sameStatedOccasion(left: CoverageRecording, right: CoverageRecording): boolean {
  const leftOccasion = statedOccasion(left);
  if (!leftOccasion || leftOccasion !== statedOccasion(right)) return false;
  // Require more than a lone qualifier word, so "live" alone cannot merge two
  // unrelated live takes. A date or venue is what makes it identifying.
  return leftOccasion.split(" ").length >= 3;
}

/**
 * Every length a Recording is known to run to: the one stamped on it, plus the
 * ones its curated Tracks actually are.
 */
function candidateLengths(recording: CoverageRecording): number[] {
  const lengths: number[] = [];
  if (recording.lengthMs != null) lengths.push(Number(recording.lengthMs));
  for (const observed of recording.observedLengthsMs ?? []) {
    if (observed != null) lengths.push(Number(observed));
  }
  return lengths.filter((value) => Number.isFinite(value) && value > 0);
}

/**
 * Two Recordings agree on length when *some* pair of the lengths they are known
 * to run to agrees. One release stamping a different runtime does not make the
 * release in hand a different performance.
 */
function anyDurationCompatible(left: CoverageRecording, right: CoverageRecording): boolean {
  const leftLengths = candidateLengths(left);
  const rightLengths = candidateLengths(right);
  // Unknown on either side is not a conflict, exactly as before.
  if (leftLengths.length === 0 || rightLengths.length === 0) return true;
  return leftLengths.some((leftMs) =>
    rightLengths.some((rightMs) => durationsCompatible(leftMs, rightMs)));
}

/**
 * "Miles Davis" and "Miles Davis Quintet" are one artist here. A mix album
 * credits its tracks to the DJ who made it, so a recording of another artist
 * that is just as long is that artist's recording and not a cover.
 */
function otherArtist(left: RecordingFacts, right: RecordingFacts): boolean {
  if (overlaps(left.artists, right.artists, (a, b) => a === b || a.startsWith(`${b} `) || b.startsWith(`${a} `))) return false;
  return left.unsureIsDifferent || lengthGap(left.recording, right.recording) > 500;
}

/** Both state something about the version, and it is not the same thing. */
function statementsConflict(left: RecordingFacts, right: RecordingFacts): boolean {
  if (left.channels && right.channels && left.channels !== right.channels) return true;
  return left.occasions.some((ours) => right.occasions.some((theirs) => occasionsConflict(ours, theirs)));
}

function factsCompatible(left: RecordingFacts, right: RecordingFacts): CompatibilityVerdict {
  if (!titlesMatch(left.baseTitle, right.baseTitle)) {
    return { compatible: false, reason: "title_mismatch" };
  }
  if (otherArtist(left, right)) return { compatible: false, reason: "artist_mismatch" };
  if (statementsConflict(left, right)
    || (left.versionKey !== right.versionKey && !occasionWordingOnly(left, right) && !lengthWordingOnly(left, right))) {
    return { compatible: false, reason: "version_mismatch" };
  }
  const lengthUnknown = lengthGap(left.recording, right.recording) === Number.POSITIVE_INFINITY;
  if (!anyDurationCompatible(left.recording, right.recording) || (lengthUnknown && left.unsureIsDifferent)) {
    return { compatible: false, reason: "duration_mismatch" };
  }
  return { compatible: true };
}

/**
 * Whether the two version keys differ only in how they word the same occasion.
 *
 * Both comments must name one identifying occasion, and every qualifier the two
 * sides disagree about must be an occasion marker. A content difference —
 * instrumental, a cappella, a remix, an edit — still vetoes, because that
 * changes the audio rather than describing when it was captured.
 */
function occasionWordingOnly(left: RecordingFacts, right: RecordingFacts): boolean {
  if (!sameStatedOccasion(left.recording, right.recording)) return false;
  const leftQualifiers = new Set(left.versionKey ? left.versionKey.split(",") : []);
  const rightQualifiers = new Set(right.versionKey ? right.versionKey.split(",") : []);
  for (const qualifier of leftQualifiers) {
    if (!rightQualifiers.has(qualifier) && !OCCASION_QUALIFIERS.has(qualifier)) return false;
  }
  for (const qualifier of rightQualifiers) {
    if (!leftQualifiers.has(qualifier) && !OCCASION_QUALIFIERS.has(qualifier)) return false;
  }
  return true;
}

/**
 * "DJ Fresh remix" and "DJ Fresh extended remix" with one ISRC and one length
 * are one track: what the words claim about the length is then not true of one.
 */
function lengthWordingOnly(left: RecordingFacts, right: RecordingFacts): boolean {
  if (lengthGap(left.recording, right.recording) >= 1000) return false;
  const isrcs = new Set((left.recording.isrcs ?? []).map(normalizeIsrc).filter(Boolean));
  if (!right.recording.isrcs?.some((isrc) => isrcs.has(normalizeIsrc(isrc)))) return false;
  const [ours, theirs] = [left, right].map(({ versionKey }) => versionKey.split(",").filter(Boolean));
  const different = [...ours.filter((word) => !theirs.includes(word)), ...theirs.filter((word) => !ours.includes(word))];
  return onlyLengthWords(different);
}

function onlyLengthWords(words: readonly string[]): boolean {
  return words.every((word) => LENGTH_QUALIFIERS.has(word) || (word === "mix" && words.includes("extended")));
}

/**
 * Could these two Recordings be the same performance?
 *
 * This is a veto, not a verdict: passing it does not merge anything, it only
 * means no evidence forbids a merge that some other rule proposes.
 */
export function recordingsCompatible(
  left: CoverageRecording,
  right: CoverageRecording,
): CompatibilityVerdict {
  return factsCompatible(recordingFacts(left), recordingFacts(right));
}

interface CandidateEdge {
  left: number;
  right: number;
  kind: CoverageEvidenceKind;
  gapMs: number;
}

/** The smallest difference between the lengths two Recordings are known to run to. */
function lengthGap(left: CoverageRecording, right: CoverageRecording): number {
  const rightLengths = candidateLengths(right);
  let gap = Number.POSITIVE_INFINITY;
  for (const a of candidateLengths(left)) {
    for (const b of rightLengths) gap = Math.min(gap, Math.abs(a - b));
  }
  return gap;
}

/** How far a pressing's fades, gaps and speed move one album track: Dire Straits' "Single-Handed Sailor" runs 4:12 or 4:43. */
const ALBUM_TWIN_LENGTH_RATIO = 0.12;
/** The same for one place on the album: "Settle Down My Boy" is track 3 of Men at Work's "Cargo", 3:30 or 4:10. */
const SAME_PLACE_LENGTH_RATIO = 0.25;
/** The same for a hit on one collection after another: Cliff Richard's "Mean Streak" of 1959 runs 1:57 to 2:03. */
const COLLECTED_SONG_LENGTH_RATIO = 0.05;
/** Two editions of an album that agree on the track title and the length have one song there, whatever its recordings are called. */
const SAME_TRACK_LENGTH_MS = 2000;

function shareTrackTitle(left: RecordingFacts, right: RecordingFacts): boolean {
  return left.trackTitles.some((title) => right.trackTitles.includes(title))
    && lengthGap(left.recording, right.recording) <= SAME_TRACK_LENGTH_MS;
}

/** "Wild Ones" and "The Wild Ones", "Mrs. Henry" and "Please Mrs. Henry". */
function oneTitleHoldsOther(left: RecordingFacts, right: RecordingFacts): boolean {
  const [ours, theirs] = [` ${left.baseTitle} `, ` ${right.baseTitle} `];
  return ours.includes(theirs) || theirs.includes(ours);
}

function sameSongOnAlbum(left: RecordingFacts, right: RecordingFacts): boolean {
  const a = left.recording;
  const b = right.recording;
  const gap = lengthGap(a, b);
  const samePlace = left.sameSongAcrossReleases && b.albumPlaces?.some((place) => a.albumPlaces?.includes(place)) === true;
  const samePlaceCloseTitle = samePlace && gap <= SAME_TRACK_LENGTH_MS && oneTitleHoldsOther(left, right);
  const sameTrack = shareTrackTitle(left, right) || samePlaceCloseTitle;
  if (statementsConflict(left, right)) return false;
  if (!sameTrack && (otherArtist(left, right) || !titlesMatch(left.baseTitle, right.baseTitle))) return false;
  const albums = new Set(a.albumIds);
  if (!b.albumIds?.some((id) => albums.has(id))) return false;
  const editions = new Set(a.editionIds);
  if (b.editionIds?.some((id) => editions.has(id))) return false;
  const lengths = [...candidateLengths(a), ...candidateLengths(b)];
  if (left.versionKey === right.versionKey) {
    return (gap === Number.POSITIVE_INFINITY && !left.unsureIsDifferent) || gap <= (samePlace ? SAME_PLACE_LENGTH_RATIO : ALBUM_TWIN_LENGTH_RATIO) * Math.max(...lengths);
  }
  // One edition of a live album writes "(live)" after every title, the next does not. Santana's "Whatever Happens
  // (Sentient version)" is the track "Whatever Happens" on every edition of Sentient.
  const markers = (facts: RecordingFacts) => new Set(facts.versionKey.split(",").filter(Boolean));
  const [ours, theirs] = [markers(left), markers(right)];
  const onlyOneSide = (marker: string) => ours.has(marker) !== theirs.has(marker);
  const onlyOccasion = [...ours, ...theirs]
    .every((marker) => !onlyOneSide(marker) || OCCASION_QUALIFIERS.has(marker)
      || (sameTrack && marker === "version"));
  // What is on a studio album and does not say it is live is the studio version, however long the concert took.
  const isStudio = (facts: RecordingFacts, own: Set<string>, other: Set<string>) => facts.recording.foundOn === "own release"
    && [...other].some((marker) => OCCASION_QUALIFIERS.has(marker) && !own.has(marker));
  return onlyOccasion && gap < 1000 && !isStudio(left, ours, theirs) && !isStudio(right, theirs, ours);
}

/** Pairs that are one song on an album, closest in length first. */
function albumTwins(facts: readonly RecordingFacts[]): Array<{ left: number; right: number; gapMs: number }> {
  const byAlbumSong = new Map<string, RecordingFacts[]>();
  for (const fact of facts) {
    const titles = new Set([fact.baseTitle, ...fact.trackTitles].filter(Boolean).map(titleBucketKey));
    for (const album of fact.recording.albumIds ?? []) {
      for (const title of titles) {
        const key = `${album} ${title}`;
        const list = byAlbumSong.get(key);
        if (list) list.push(fact);
        else byAlbumSong.set(key, [fact]);
      }
    }
    for (const place of fact.recording.albumPlaces ?? []) {
      const list = byAlbumSong.get(place);
      if (list) list.push(fact);
      else byAlbumSong.set(place, [fact]);
    }
  }
  const twins: Array<{ left: number; right: number; gapMs: number }> = [];
  for (const list of byAlbumSong.values()) {
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        if (!sameSongOnAlbum(list[i], list[j])) continue;
        const ids = [list[i].recording.recordingId, list[j].recording.recordingId].sort((a, b) => a - b);
        twins.push({ left: ids[0], right: ids[1], gapMs: lengthGap(list[i].recording, list[j].recording) });
      }
    }
  }
  return twins.sort((a, b) => a.gapMs - b.gapMs || a.left - b.left || a.right - b.right);
}

function isSingleVersion(facts: RecordingFacts): boolean {
  return facts.versionKey.split(",").every((qualifier) => !qualifier || SINGLE_VERSION_QUALIFIERS.has(qualifier));
}

/**
 * "Taxman" next to "Taxman (mono)" is the stereo one, if MusicBrainz knows both
 * kinds of that song. Where it only ever says "mono", as with Elvis Presley's
 * first records, the others are mono too and nobody wrote it down.
 */
function assumeStereoNextToMono(factsById: Map<number, RecordingFacts>, always: boolean): void {
  const songOf = (facts: RecordingFacts) => `${facts.baseTitle} ${facts.versionKey}`;
  const stated = new Map<string, Set<string>>();
  for (const facts of factsById.values()) {
    if (facts.channels) stated.set(songOf(facts), (stated.get(songOf(facts)) ?? new Set()).add(facts.channels));
  }
  for (const facts of factsById.values()) {
    if (facts.channels === null && (always || stated.get(songOf(facts))?.size === 2)) facts.channels = "stereo";
  }
}

function append(lists: Map<string, number[]>, key: string, id: number): void {
  const list = lists.get(key);
  if (list) list.push(id);
  else lists.set(key, [id]);
}

/**
 * Resolve coverage units for exactly the Recordings handed in.
 *
 * Nothing outside `recordings` can influence the answer, which is what lets an
 * Album page ask about thirty Recordings without paying for a hundred thousand.
 */
export function resolveCoverageUnits(
  recordings: readonly CoverageRecording[],
  options: CoverageOptions = {},
): CoverageUnitResolution {
  const byId = new Map<number, CoverageRecording>();
  for (const recording of recordings) {
    const id = Number(recording.recordingId);
    if (!Number.isFinite(id) || id <= 0) continue;
    byId.set(id, recording);
  }
  const factsById = new Map<number, RecordingFacts>();
  for (const [id, recording] of byId) factsById.set(id, recordingFacts(recording, options));
  assumeStereoNextToMono(factsById, options.unsureIsDifferent === true);

  const parent = new Map<number, number>();
  // Membership is tracked as components merge. Deriving it by scanning every
  // recording per edge made the resolver quadratic: on a 32k-recording scope
  // that was ~157s, against ~1s for the same answer here.
  const componentMembers = new Map<number, number[]>();
  for (const id of byId.keys()) {
    parent.set(id, id);
    componentMembers.set(id, [id]);
  }
  const find = (id: number): number => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root)!;
    let cursor = id;
    while (parent.get(cursor) !== root) {
      const next = parent.get(cursor)!;
      parent.set(cursor, root);
      cursor = next;
    }
    return root;
  };

  /** Lowest id roots the class so unit ids stay stable across runs. */
  const merge = (left: number, right: number): void => {
    const [keep, absorb] = left < right ? [left, right] : [right, left];
    parent.set(absorb, keep);
    componentMembers.set(keep, [...componentMembers.get(keep)!, ...componentMembers.get(absorb)!]);
    componentMembers.delete(absorb);
  };

  for (const edge of albumTwins([...factsById.values()])) {
    const left = find(edge.left);
    const right = find(edge.right);
    if (left === right) continue;
    const leftMembers = componentMembers.get(left)!;
    const rightMembers = componentMembers.get(right)!;
    if (leftMembers.every((a) => rightMembers.every((b) => sameSongOnAlbum(factsById.get(a)!, factsById.get(b)!)))) {
      merge(left, right);
    }
  }
  // From here on such a class is one Recording that runs to several lengths.
  for (const members of componentMembers.values()) {
    if (members.length < 2) continue;
    const shared: RecordingFacts = {
      ...factsById.get(members[0])!,
      versionKey: members.map((id) => factsById.get(id)!.versionKey).sort((x, y) => y.length - x.length)[0],
      channels: members.map((id) => factsById.get(id)!.channels).find(Boolean) ?? null,
      occasions: members.flatMap((id) => factsById.get(id)!.occasions),
      recording: {
        ...byId.get(members[0])!,
        observedLengthsMs: members.flatMap((id) => candidateLengths(byId.get(id)!)),
      },
    };
    for (const id of members) factsById.set(id, shared);
  }

  const edges: CandidateEdge[] = [];
  const addEdge = (left: number, right: number, kind: CoverageEvidenceKind) => {
    if (left === right || !byId.has(left) || !byId.has(right)) return;
    edges.push({
      left: Math.min(left, right),
      right: Math.max(left, right),
      kind,
      gapMs: lengthGap(factsById.get(left)!.recording, factsById.get(right)!.recording),
    });
  };

  // Exact catalogue identity: MusicBrainz merges / Servarr old recording ids.
  for (const recording of byId.values()) {
    for (const alias of recording.aliasRecordingIds || []) {
      addEdge(recording.recordingId, Number(alias), "recording_identity");
    }
  }

  // Shared ISRC — very strong, still subject to the compatibility veto.
  const byIsrc = new Map<string, number[]>();
  for (const recording of byId.values()) {
    for (const raw of recording.isrcs || []) {
      const isrc = normalizeIsrc(raw);
      if (!isrc) continue;
      append(byIsrc, isrc, recording.recordingId);
    }
  }
  for (const list of byIsrc.values()) {
    const unique = [...new Set(list)].sort((a, b) => a - b);
    for (let i = 1; i < unique.length; i += 1) addEdge(unique[0], unique[i], "isrc");
  }

  // Title + duration — the weakest rule, and the reason duration is mandatory
  // here: title alone cannot tell a re-recording from its original.
  const byTitle = new Map<string, number[]>();
  // Masked titles are rare, so they get their own narrow fan-out rather than
  // making every candidate pair go through the looser shape key.
  const byShape = new Map<string, number[]>();
  const maskedIds: number[] = [];
  for (const recording of byId.values()) {
    if (recording.lengthMs == null || !Number.isFinite(Number(recording.lengthMs))) continue;
    const { baseTitle, versionKey } = factsById.get(recording.recordingId)!;
    if (!baseTitle) continue;

    const exactKey = `${baseTitle} ${versionKey}`;
    append(byTitle, exactKey, recording.recordingId);

    const shapeKey = `${titleBucketKey(baseTitle)} ${versionKey}`;
    append(byShape, shapeKey, recording.recordingId);
    if (baseTitle.includes("#")) maskedIds.push(recording.recordingId);
  }
  for (const list of byTitle.values()) {
    const unique = [...new Set(list)].sort((a, b) => a - b);
    for (let i = 0; i < unique.length; i += 1) {
      for (let j = i + 1; j < unique.length; j += 1) {
        addEdge(unique[i], unique[j], "title_duration");
      }
    }
  }
  // A masked spelling reaches its unmasked twin only through the shape bucket.
  for (const maskedId of maskedIds) {
    const { baseTitle, versionKey } = factsById.get(maskedId)!;
    const shapeKey = `${titleBucketKey(baseTitle)} ${versionKey}`;
    for (const candidateId of byShape.get(shapeKey) ?? []) {
      addEdge(maskedId, candidateId, "title_duration");
    }
  }

  // Admit strongest evidence first, and only while the resulting component stays
  // internally consistent: every member of one side must be compatible with
  // every member of the other. That is what stops A≈B, B≈C from implying A≈C.
  // Of equal evidence the closest length goes first: a near miss admitted before
  // an exact match can keep the exact one out.
  edges.sort((a, b) =>
    EVIDENCE_RANK[a.kind] - EVIDENCE_RANK[b.kind]
    || (a.gapMs === b.gapMs ? 0 : a.gapMs - b.gapMs)
    || a.left - b.left
    || a.right - b.right);

  const rejections: CoverageRejection[] = [];
  for (const edge of edges) {
    const leftRoot = find(edge.left);
    const rightRoot = find(edge.right);
    if (leftRoot === rightRoot) continue;

    const leftMembers = componentMembers.get(leftRoot)!;
    const rightMembers = componentMembers.get(rightRoot)!;

    if (edge.kind !== "recording_identity") {
      let blocked: CoverageRejectionReason | null = null;
      outer: for (const a of leftMembers) {
        for (const b of rightMembers) {
          const verdict = factsCompatible(factsById.get(a)!, factsById.get(b)!);
          if (!verdict.compatible) {
            blocked = a === edge.left && b === edge.right ? verdict.reason : "component_conflict";
            break outer;
          }
        }
      }
      if (blocked) {
        rejections.push({ left: edge.left, right: edge.right, kind: edge.kind, reason: blocked });
        continue;
      }
    }

    merge(leftRoot, rightRoot);
  }

  const byTitleOnly = new Map<string, number[]>();
  for (const [id, facts] of factsById) if (facts.baseTitle) append(byTitleOnly, facts.baseTitle, id);
  const namesakes = (id: number): Array<{ root: number; members: RecordingFacts[] }> =>
    [...new Set(byTitleOnly.get(factsById.get(id)!.baseTitle)?.map(find))]
      .filter((root) => root !== find(id))
      .map((root) => ({ root, members: componentMembers.get(root)!.map((member) => factsById.get(member)!) }))
      .filter(({ members }) => members.every((other) =>
        !otherArtist(other, factsById.get(id)!) && !statementsConflict(other, factsById.get(id)!)));
  const mergeInto = (id: number, root: number): void => {
    const own = find(id);
    merge(Math.min(own, root), Math.max(own, root));
  };

  // MusicBrainz has a recording for nearly every collection a hit was put on. One that says nothing about its version
  // is the song of the artist's own release or, without one, of the recording that most collections have.
  const mergeCollectedSongs = (): void => {
    const units = [...componentMembers].map(([root, ids]) => {
      const members = ids.map((id) => factsById.get(id)!);
      const lengths = members.flatMap((member) => candidateLengths(member.recording));
      const found = new Set(ids.map((id) => byId.get(id)!.foundOn));
      const own = found.has("own release");
      const isPlain = lengths.length > 0 && members.every((member) => member.versionKey === "" && member.baseTitle
        && (own || member.occasions.every(({ dates, shows, words }) => dates.length + shows.length + words.size === 0)));
      return { root, size: ids.length, lengths, isPlain, own, collected: found.size === 1 && found.has("compilation") };
    }).filter((unit) => unit.isPlain && (unit.own || unit.collected));
    units.sort((a, b) => Number(b.own) - Number(a.own) || b.size - a.size || a.root - b.root);
    const songs = new Map<number, readonly number[]>();
    for (const { root, lengths, own } of units) {
      const gapTo = (others: readonly number[]) => Math.min(...lengths.flatMap((a) => others.map((b) => Math.abs(a - b) / Math.max(a, b))));
      const [song] = own ? [] : namesakes(root)
        .filter((other) => songs.has(other.root))
        .map((other) => ({ root: other.root, gap: gapTo(songs.get(other.root)!) }))
        .filter(({ gap }) => gap <= COLLECTED_SONG_LENGTH_RATIO)
        .sort((a, b) => a.gap - b.gap || a.root - b.root);
      if (!song) {
        songs.set(root, lengths);
        continue;
      }
      const songLengths = songs.get(song.root)!;
      mergeInto(root, song.root);
      songs.set(find(root), songLengths);
    }
  };

  // Nothing contradicts that a recording without a length is the only other one of that name.
  // Two without a length stay apart: neither says anything about the other.
  for (const [id, facts] of factsById) {
    if (options.unsureIsDifferent || candidateLengths(facts.recording).length > 0) continue;
    const same = namesakes(id).filter(({ members }) => members.every((other) => other.versionKey === facts.versionKey));
    if (same.length === 1 && same[0].members.some((other) => candidateLengths(other.recording).length > 0)) mergeInto(id, same[0].root);
  }
  if (options.singleVersionsAreDuplicates) {
    for (const [id, facts] of factsById) {
      const lengths = candidateLengths(facts.recording);
      if (facts.recording.albumIds?.length || lengths.length === 0 || !isSingleVersion(facts)) continue;
      const longer = namesakes(id)
        .filter(({ members }) => members.some((other) => other.versionKey === "")
          && members.every((other) => onlyLengthWords(other.versionKey.split(",").filter(Boolean))))
        .map(({ root, members }) => ({
          root,
          length: Math.min(...members.flatMap((other) => other.recording.albumIds?.length ? candidateLengths(other.recording) : [])
            .filter((length) => length > Math.max(...lengths))),
        }))
        .filter(({ length }) => Number.isFinite(length))
        .sort((left, right) => left.length - right.length || left.root - right.root)[0];
      if (longer) mergeInto(id, longer.root);
    }
  }

  if (options.sameSongAcrossReleases ?? !options.unsureIsDifferent) mergeCollectedSongs();

  const unitByRecording = new Map<number, number>();
  for (const id of byId.keys()) unitByRecording.set(id, find(id));
  const unitsOf = (kind: VersionKind): Set<number> => new Set([...componentMembers]
    .filter(([, ids]) => ids.every((id) => factsById.get(id)!.versionKey.split(",").some((qualifier) => VERSION_KINDS[kind].includes(qualifier))))
    .map(([root]) => root));
  return { unitByRecording, rejections, unitsOfKind: { live: unitsOf("live"), demo: unitsOf("demo"), remix: unitsOf("remix") } };
}
