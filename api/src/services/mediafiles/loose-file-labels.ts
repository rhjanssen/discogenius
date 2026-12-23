import path from "node:path";

/** What the folders around a loose file say about it. */
export interface FolderIdentity {
    artist: string | null;
    album: string | null;
    year: number | null;
    disc: number | null;
}

const DISC_FOLDER = /^(?:cd|dis[ck]|volume|vol)[\s._-]*(\d{1,2})$/i;
/** Folders that hold albums of anybody. */
const COLLECTION_FOLDER = /^(?:downloads?|incoming|imports?|new|unsorted|to sort|misc|temp|music|albums|mixtapes|bootlegs|singles|eps)$/i;
const YEAR = /^(?:19|20)\d{2}$/;
const FORMAT_WORD = "flac|mp3|alac|aac|m4a|ogg|opus|wav|web|cd|vinyl|lossless|hi-?res|v[02]|(?:16|24)[\\s-]*bit|\\d{3}\\s*k(?:bps)?|320";
const FORMAT_SUFFIX = new RegExp(`(?:[\\s-]+|\\s*\\()(?:${FORMAT_WORD})\\)?$`, "i");

function spaced(value: string): string {
    const readable = /\s/.test(value) ? value : value.replace(/_/g, " ");
    return readable.replace(/\s+/g, " ").trim();
}

function sameLabel(left: string, right: string): boolean {
    const key = (value: string) => value.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
    return key(left) === key(right);
}

/** "Name - Name" as its parts, for the dashes people type. Without spaces a bare "-" separates too. */
function splitLabel(value: string): string[] {
    const separator = /[\s_][-\u2013\u2014]+[\s_]/.test(value) ? /[\s_]+[-\u2013\u2014]+[\s_]+/ : /\s/.test(value) ? null : /-+/;
    return (separator ? value.split(separator) : [value]).map(spaced).filter(Boolean);
}

/**
 * Artist, album and disc from the folders a file sits in, for files whose tags
 * do not say: "Artist/Album (2012) [FLAC]/CD1", "Artist - Album", "2012 - Album".
 * Files directly in the library root belong to no folder.
 */
export function readFolderIdentity(folder: string, rootPath: string): FolderIdentity {
    const segments = path.relative(rootPath, folder).split(path.sep).filter((segment) => segment && segment !== "..");
    const disc = DISC_FOLDER.exec(segments.at(-1)?.trim() ?? "");
    if (disc) segments.pop();
    const identity: FolderIdentity = { artist: null, album: null, year: null, disc: disc ? Number(disc[1]) : null };
    const albumFolder = segments.pop();
    if (!albumFolder) return identity;

    const label = (segment: string) => segment.replace(/\{[^}]*\}/g, " ");
    const year = /[([]((?:19|20)\d{2})[)\]]/.exec(albumFolder);
    let album = label(albumFolder).replace(/\[[^\]]*\]/g, " ").replace(/\((?:19|20)\d{2}\)/g, " ").trim();
    while (FORMAT_SUFFIX.test(album)) album = album.replace(FORMAT_SUFFIX, "").trim();
    let parts = splitLabel(album);
    const yearPart = parts.length > 1 ? parts.findIndex((part) => YEAR.test(part)) : -1;
    identity.year = year ? Number(year[1]) : yearPart >= 0 ? Number(parts[yearPart]) : null;
    if (yearPart >= 0) parts = parts.filter((_, index) => index !== yearPart);

    const above = segments.pop();
    const parent = above && !COLLECTION_FOLDER.test(above.trim()) ? above : undefined;
    if (parent) {
        identity.artist = spaced(label(parent)) || null;
        if (parts.length > 1 && identity.artist && sameLabel(parts[0], identity.artist)) parts = parts.slice(1);
    } else if (parts.length > 1) {
        identity.artist = parts[0];
        parts = parts.slice(1);
    }
    identity.album = parts.join(" - ") || null;
    return identity;
}

export interface FileNameFacts {
    title: string;
    track: number | null;
    disc: number | null;
}

/**
 * Titles and track numbers from the names of all files in one folder, for files
 * without tags (Lidarr AggregateFilenameInfo). What every name shares is the
 * artist or album, so it is not part of the title. A number counts as the track
 * number only when every file starts with its own.
 */
export function readFileNames(fileNames: readonly string[]): FileNameFacts[] {
    let names = fileNames.map((name) => splitLabel(path.parse(name).name.trim()));
    const facts = names.map((): FileNameFacts => ({ title: "", track: null, disc: null }));

    const takeNumbers = (): boolean => {
        const numbered = names.map((parts) => {
            const [, disc, track, rest] = /^(?:(\d)[-.](?=\d))?(\d{1,3})(?:[.)_\s]+(?:\2[.)_\s]+)?(.*))?$/s.exec(parts[0] ?? "") ?? [];
            const title = [rest?.trim() ?? "", ...parts.slice(1)].filter(Boolean);
            return track && title.length > 0 ? { disc, track, title } : null;
        });
        if (numbered.some((entry) => !entry)) return false;
        if (new Set(numbered.map((entry) => `${entry!.disc}:${Number(entry!.track)}`)).size !== numbered.length) return false;
        // One name alone cannot show that its number is not part of the title ("7 Years").
        if (numbered.length === 1 && !/^(?:0|\d+[.)-]|\d+$)/.test(names[0][0])) return false;
        numbered.forEach((entry, index) => {
            const number = Number(entry!.track);
            const discInNumber = !entry!.disc && number > 100 && number % 100 !== 0;
            facts[index].track = discInNumber ? number % 100 : number;
            facts[index].disc = entry!.disc ? Number(entry!.disc) : discInNumber ? Math.floor(number / 100) : null;
        });
        names = numbered.map((entry) => entry!.title);
        return true;
    };
    const dropShared = () => {
        if (names.length === 1) {
            names = [names[0].slice(-1)];
            return;
        }
        while (names.every((parts) => parts.length > 1 && sameLabel(parts[0], names[0][0]))) names = names.map((parts) => parts.slice(1));
        while (names.every((parts) => parts.length > 1 && sameLabel(parts.at(-1)!, names[0].at(-1)!))) names = names.map((parts) => parts.slice(0, -1));
    };

    const numbered = takeNumbers();
    dropShared();
    if (!numbered && takeNumbers()) dropShared();
    names.forEach((parts, index) => { facts[index].title = parts.join(" - "); });
    return facts;
}
