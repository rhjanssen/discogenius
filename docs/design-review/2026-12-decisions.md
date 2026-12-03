# Discogenius product-owner decisions (December 2026)

This file is the **source of truth** for product decisions made in December 2026. Where it conflicts with the synthesis (`2026-12-synthesis.md`), the UX/architecture comparison (`2026-12-ux-architecture-comparison.md`), the Gemini design review, or the Claude code review, **this file wins**.

Sources (all comments by Robert, repo owner):

- [PR #199 comment 7389877492](https://github.com/rhjanssen/discogenius/pull/199#issuecomment-7389877492) (3 Dec 2026)
- [PR #205 comment 7395707678](https://github.com/rhjanssen/discogenius/pull/205#issuecomment-7395707678) (4 Dec 2026)
- [PR #205 comment 7395802470](https://github.com/rhjanssen/discogenius/pull/205#issuecomment-7395802470) (4 Dec 2026; **overrides 7395707678** where they conflict)

Agent effort was also applied as the repository variable `CLAUDE_EFFORT=medium` (already set).

## 1. Product goal

A well-structured, complete, offline, self-hostable music library in stereo, Dolby Atmos and music videos.

Lidarr is the closest model for that goal. Aurral is the inspiration for making it *easy to add new music*, in the same spirit as a streaming service's Discover playlists.

The existing Atmos/spatial and music-video libraries stay. MusicBrainz stays the canonical identity; providers are availability and download only.

## 2. Visual direction

- **Keep UltraBlur.** The visual direction leans towards Plex / Plexamp, with UltraBlur backgrounds, inside Fluent UI v9.
- The earlier decision in comment 7395707678 to "remove UltraBlur completely" was a misunderstanding and is **withdrawn**. Comment 7395802470 is the decision.

## 3. Redesign method (deletion-first)

- First inventory what already exists, decide what can go, and delete it. Only then rewrite or add anything.
- Dashboard "Library maintenance" buttons: **remove them, don't move them.** (This overrides the synthesis C3 / phase 1.3 wording that relocates the four actions to other menus.)
- Rename, retag and similar actions that already exist on Library, Artist or Album pages can stay there if they are still wanted after the inventory. Do not reinvent those buttons on a new panel.

## 4. Database

Cleanup and optimisation are fine. Do **not** delete tables, columns or data just because they are unused today — some of it may be used later. Only remove something that is clearly dead or duplicated, and justify each removal.

## 5. Agents

Claude and Gemini both run on **medium** by default (`CLAUDE_EFFORT=medium`). This overrides the earlier `CLAUDE_EFFORT=high` wording in the synthesis. The repository variable is already `medium`.

## 6. Adding an artist

Add an artist with **one click on plus**, using sensible defaults. Settings stay editable afterwards.

## 7. Editions

Default edition mode is **compact (`standard`)**.

## 8. Artist top tracks

Keep the current provider `ArtistTopTracks` section until ListenBrainz popular tracks replace it, then remove it. Do not delete it in the first cleanup pass.

## 9. Discovery

- `discovery.enabled` is **on by default**.
- Focus on followable external lists: popular music overall, popular music in a genre (ListenBrainz or other open data), and Discover-style playlists.
- Reading playlists from Plex or Jellyfin is low value, because you cannot add music there that you do not already have. Phase 5a (read-only Plex/Jellyfin gap view) is therefore **low priority**.
- **New releases of artists the user already follows:** auto-monitor and auto-download stay **on by default** (keep the existing monitoring cycle).
- **No snowball:** similar artists must never be auto-monitored. There was an earlier bug that did this; guard against it explicitly.

## 10. Playlists

- The focus is Phase 5b: followable external playlists, with opt-in auto-download and `.m3u8` export.
- **Default, kept simple:** adding one track from a playlist **monitors the whole artist** (full discography, with the existing curation and deduplication).
- A setting (per playlist or global) gives the alternative: "only these tracks, don't monitor the artist." Those tracks come in as standalone wanted tracks.
- **Second-order artists:** if the user follows Dire Straits and a few Mark Knopfler tracks appear (on a compilation or playlist), keep those tracks, but do not monitor Mark Knopfler's full discography. Model this explicitly: followed artist vs. track-only / second-order artist.
- A lean data-model proposal for track-only / second-order artists is still wanted (not decided in detail here). Propose the lean option first.

## 11. What this file overrides (quick index)

| Topic | Earlier text | Decision here |
|---|---|---|
| UltraBlur | Comparison Q1 open; comment 7395707678 said remove completely | **Keep**, Plex/Plexamp look, Fluent UI v9 |
| Maintenance buttons | Synthesis C3 / 1.3: remove panel and relocate the four actions | **Remove, do not move** |
| Unused DB tables | Some reviews proposed dropping unused tables | Only drop what is clearly dead or duplicated, with justification |
| Agent effort | Synthesis Phase 0: `CLAUDE_EFFORT=high` | **`CLAUDE_EFFORT=medium`** |
| ArtistTopTracks | Comparison Q2: delete now vs later | Keep until ListenBrainz replaces them |
| Default edition mode | Comparison Q3: propose `standard` | **Compact (`standard`)** |
| Add artist | Comparison open question | **One-click plus** |
| Playlists | Synthesis/comparison 5a then 5b equally | **5a low priority**; 5b (external follow + auto-download) is the focus |
| Playlist track add | Comparison 5b said "never auto-monitor the whole artist unless the user clicks Monitor" | **Default is monitor the whole artist**; track-only is an explicit setting |
| Similar artists | Discovery ideas included similar-artist features | Never auto-monitor similar artists (no snowball) |
| Discovery default | Comparison Q: on or off | **`discovery.enabled` on by default** |
