import assert from "node:assert/strict";
import test from "node:test";
import { readFileNames, readFolderIdentity } from "./loose-file-labels.js";

const folder = (relative: string) => readFolderIdentity(`/music/${relative}`, "/music");

test("folders name the artist, album, year and disc", () => {
    assert.deepEqual(folder("Bastille - Other Peoples Heartache Pt 4"),
        { artist: "Bastille", album: "Other Peoples Heartache Pt 4", year: null, disc: null });
    assert.deepEqual(folder("Bastille/Other People's Heartache (2012) [FLAC]"),
        { artist: "Bastille", album: "Other People's Heartache", year: 2012, disc: null });
    assert.deepEqual(folder("Bastille {mbid-7808accb-6395-4b25-858c-678bbb73896b}/2013 - Bad Blood/CD2"),
        { artist: "Bastille", album: "Bad Blood", year: 2013, disc: 2 });
    assert.deepEqual(folder("Bastille/Bastille - VS. (Other People's Heartache, Pt. III) - MP3 320"),
        { artist: "Bastille", album: "VS. (Other People's Heartache, Pt. III)", year: null, disc: null });
    assert.deepEqual(folder("Dire_Straits-Making_Movies-1980"),
        { artist: "Dire Straits", album: "Making Movies", year: 1980, disc: null });
    assert.deepEqual(folder("Downloads/Bastille - VS"), { artist: "Bastille", album: "VS", year: null, disc: null });
    assert.deepEqual(folder("Taylor Swift/1989"), { artist: "Taylor Swift", album: "1989", year: null, disc: null });
    assert.deepEqual(folder(""), { artist: null, album: null, year: null, disc: null });
});

test("file names give the track number and the title", () => {
    assert.deepEqual(readFileNames(["1. Wild World (Intro) [feat. Kianja].m4a", "10. Warmth (Outro).m4a"]), [
        { track: 1, disc: null, title: "Wild World (Intro) [feat. Kianja]" },
        { track: 10, disc: null, title: "Warmth (Outro)" },
    ]);
    assert.deepEqual(readFileNames(["01 - Bastille - Adagio.mp3", "02 - Bastille - Of the Night.mp3"]).map((fact) => fact.title),
        ["Adagio", "Of the Night"]);
    assert.deepEqual(readFileNames(["Bastille - OPH - 01 - Adagio.mp3", "Bastille - OPH - 02 - Skulls - Live.mp3"]), [
        { track: 1, disc: null, title: "Adagio" },
        { track: 2, disc: null, title: "Skulls - Live" },
    ]);
    assert.deepEqual(readFileNames(["01-dire_straits-tunnel_of_love.flac", "02-dire_straits-romeo_and_juliet.flac"]).map((fact) => fact.title),
        ["tunnel of love", "romeo and juliet"]);
    assert.deepEqual(readFileNames(["01 01. ADAGIO (ft. Maiday).mp3", "02 02. TITANIUM.mp3"]).map((fact) => fact.title), ["ADAGIO (ft. Maiday)", "TITANIUM"]);
    assert.deepEqual(readFileNames(["107 - My Generation.flac", "201 - Substitute.flac"]).map(({ disc, track }) => [disc, track]), [[1, 7], [2, 1]]);
    assert.deepEqual(readFileNames(["1-03 Pompeii.flac", "2-01 Poet.flac"]).map(({ disc, track }) => [disc, track]), [[1, 3], [2, 1]]);
});

test("a number that belongs to the title is no track number", () => {
    assert.deepEqual(readFileNames(["7 Years.mp3"]), [{ track: null, disc: null, title: "7 Years" }]);
    assert.deepEqual(readFileNames(["99 Problems.mp3", "Encore.mp3"]).map((fact) => fact.title), ["99 Problems", "Encore"]);
    assert.deepEqual(readFileNames(["03 7 Years.mp3"]), [{ track: 3, disc: null, title: "7 Years" }]);
});
