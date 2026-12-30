# Materials and layering (design spec)

Status: **normative** for all UI work (issue #262 and later). Implementers and reviewers must follow it; deviations need a note in the PR.

## Sources
- Fluent 2 (web) / Fluent UI React v9: tokens and components come first (`tokens.*`, `shadow*`, `borderRadius*`, `strokeWidth*`).
- WinUI 3 / Windows design guidance on learn.microsoft.com: *Materials* (Mica, Acrylic, Smoke), *Layering and elevation*, *Color*, *Geometry*.
- Exact WinUI fill values: `microsoft-ui-xaml/controls/dev/CommonStyles/Common_themeresources_any.xaml` (checked 2026-12-17).

## Deliberate deviations from WinUI
1. **UltraBlur replaces Mica, on pages that show artwork.** Artist, album and video pages take the colours of their artwork (crossfade on change). Every other page rests on a plain neutral base: near black in dark, near white in light, as in Aurral. A coloured base everywhere was tried and dropped: it made the pages that do have artwork less special. The base is a step darker than WinUI's `#202020`, and dark cards have a light stroke, so that pane, content and card still read as three layers without a tint. Settings > Appearance has the accent colour and whether colours come from artwork: never, on its pages, or on other pages also from what is playing. The accent always comes from the same artwork as the background.
2. **Acrylic (glass) on chrome and light-dismiss transient surfaces** (nav pane, title/app bar, flyouts, menus, tooltips, toasts) via `backdrop-filter`. **Modal dialogs are not glass**: like WinUI ContentDialog they get an (near-)solid fill of their own plus a Smoke overlay that dims the page.
3. Fluent 2 web shadows are used instead of XAML ThemeShadow depths.

## Layer model (bottom → top)
1. **Base**: UltraBlur. Gives every page its subtle tint. Never more than one UltraBlur instance on screen.
2. **Layer**: the main content region / page panel that sits on the base (WinUI `LayerFill` / `LayerOnMicaBaseAlt`). Translucent so the base tint shows through.
3. **Cards / containers**: content cards, list containers, settings groups (WinUI `CardBackgroundFill`). Translucent, graded. Only where grouping is useful; headers, hero text, artwork grids and simple lists may sit **directly on the base or layer** with no card.
4. **Subtle fills**: hover/pressed states on list rows, subtle buttons (`SubtleFill`).
5. **Transient**: flyouts, menus, tooltips: Acrylic + overlay radius + higher shadow. **Modal dialogs**: solid/near-solid fill (ContentDialog), page dimmed with **Smoke**, `shadow64`.
6. **Solid**: only where translucency would hurt legibility or performance (fallbacks, very dense tables, text over busy artwork without a layer).

## Token table

Alpha written as % of the colour (WinUI ARGB). D = dark, L = light.

| Surface | Material | Fill D | Fill L | Stroke | Shadow | Radius |
|---|---|---|---|---|---|---|
| Page base (library, discover, activity, settings, system) | Solid base (UltraBlur of what is playing, if chosen) | `#161616` | `#F3F3F3` | none | none | 0 |
| Page base (artist, album, now playing) | UltraBlur from artwork, crossfade 300–400 ms | artwork blur + scrim to keep ≥4.5:1 text contrast | same | none | none | 0 |
| Content region / main panel on base | Layer | `#FFFFFF` @5%: as light as WinUI's LayerFill on the neutral base, without greying the colours of artwork | `#FFFFFF` @50% | 1px `CardStroke` only on the edge that meets chrome | none | 8px where it meets chrome: top-left at the navigation pane, and bottom-left while the player shows (WinUI NavigationView content) |
| Content card (default) | Card | `#FFFFFF` @5% (CardBackground Default) | `#FFFFFF` @70% | 1px `#FFFFFF` @7% D / `#000000` @6% L (CardStroke) | Fluent `shadow2` or none | 4px controls/cards (`borderRadiusMedium`); 8px large cards (`borderRadiusXLarge`) |
| Secondary card / nested group / list container | Card secondary | `#FFFFFF` @3% | `#F6F6F6` @50% | CardStroke | none | 4px |
| Emphasised card / selected tile | Card tertiary | `#FFFFFF` @7% | `#FFFFFF` solid | CardStroke | `shadow4` | 4–8px |
| List row hover / pressed, subtle buttons | Subtle | `#FFFFFF` @6% / @4% | `#000000` @3.7% / @2.4% | none | none | 4px |
| Selected segment, toggle or option | Selected | `#FFFFFF` @14% | `#000000` @8% | as unselected | none | 4px |
| Nav pane, app bar, player bar | Acrylic without a tint, one surface (`ChromeBackdrop`, `acrylicFillStyles`) | the base, with `#161616` @50% over it | the base, with `#F3F3F3` @50% over it | 1px CardStroke where the content layer meets it; SurfaceStroke on a bar without a pane beside it | none | 0 |
| Flyout, menu, combobox popup, tooltip | Acrylic (in-app) | tint `#2C2C2C` @15%, luminosity `#2C2C2C` @89%, blur 30px, fallback `#2C2C2C` | luminosity `#FCFCFC` @89%, blur 30px, fallback `#F9F9F9` | 1px SurfaceStrokeFlyout `#000000` @20% D / @6% L | `shadow16` (tooltip `shadow8`) | 8px (overlay) |
| Dialog / modal (ContentDialog-style) | **Solid layer, not glass**: body `SolidBackground Base` `#202020` / `#F3F3F3`; content area may use LayerFill Alt (`#FFFFFF` @5% D / solid `#FFFFFF` L); command bar row `SolidBackground Base` | — | — | 1px SurfaceStroke `#757575` @40% | `shadow64` | 8px (overlay) |
| Page behind an open dialog / modal | Smoke overlay (always with dialogs) | `#000000` @30% | `#000000` @30% | — | — | — |
| Content on Acrylic (e.g. card inside a flyout) | LayerOnAcrylic | `#FFFFFF` @3.5% | `#FFFFFF` @25% | ControlStroke | none | 4px |
| Button, input, search box, drop-down | Control (ControlFill Default / Secondary / Tertiary) | `#FFFFFF` @6% / 9% hover / 4% pressed | `#FFFFFF` @70% / `#F9F9F9` @50% / @30% | Fluent control stroke | none | 4px |
| Fallback (reduced transparency, no backdrop-filter, low-end) | Solid | the base `#161616`, with every translucent fill flattened onto it | the same on `#F3F3F3` | same strokes | same | same |

Implement these as CSS custom properties (`--dg-fill-layer`, `--dg-fill-card`, `--dg-fill-card-secondary`, `--dg-fill-subtle-*`, `--dg-fill-smoke`, `--dg-material-acrylic-*`, `--dg-stroke-card`, `--dg-stroke-surface`) generated per theme in `app/src/theme/theme.ts`, mapped onto Fluent v9 tokens where a v9 token exists. No raw hex/rgba in components.

## Rules
- **Nothing pushes a page down that is not about that page.** A state of the whole app (a service that needs a sign-in) is one button in the app bar with the details behind it, plus a toast when it changes. A `MessageBar` belongs to the page or section it is on.
- **The app bar does not move.** Its buttons keep their place; one that cannot be used is disabled, not removed.
- **Accent buttons are for the one main action.** A warning is an icon and words, never an accent-coloured slab.
- **Graded translucency, not solid cards.** Cards are translucent so the base tint unifies the page; light theme uses higher alpha than dark, as in WinUI.
- **A state never hides the surface.** Hover, pressed and selected are translucent steps on it (theme tokens `colorNeutralBackground1*`, `colorSubtleBackground*`), not a flat grey.
- **Card only when it helps**: grouping of related controls (settings sections), repeated items with actions, status blocks. Hero headers, artwork grids, track lists sit on the layer/base directly.
- **An artist opens with the round portrait**, the same one as in the library, left beside the title on a desktop and centred on a phone; UltraBlur takes its colours. A wide photo behind it was tried and dropped: it repeats the same faces, crowds the portrait and pushes a row of albums off the screen.
- **A picture has to tell something.** A list of songs by many artists (Tracks, playlists) shows the artist's picture beside the name; on an artist or album page it would be the same picture on every row, so there it is the names only, and no artist column at all when nobody else is credited.
- **Pages use the whole window.** `main` is a size container; card grids and carousels share one card size per container width (`cardStyles.ts`: 3 on a phone, 6 on Full HD; a wider window shows more covers of about that size, which grow until one more fits, so a grid row never ends in half a gap. A carousel keeps the fixed size: a card cut off at the edge shows that it scrolls). Only running text and forms have a maximum width.
- **The background and the accent of a cover are chosen apart** (`extractColorsFromImage.ts`). The background takes up to four colours that each cover at least 2% of its coloured area, in the corner nearest to where the cover has them; tints of one colour count as one, and the largest colour gets more than one corner. So it reads as the cover out of focus. The accent is the most telling colour and may be a small detail: a red bracelet on a muted photo. A grey cover stays grey and leaves the accent to the user's own. Light mode is a pale wash, lighter than Plexamp's, because black text has to read on it.
- **A header holds what identifies the page and what you can do there.** The title lines up with the top of the artwork, the buttons with its bottom. Longer text (review, biography) goes in the About section at the end of the page and opens in place, not in a window.
- **A table says a thing once.** One quality column holds the quality of the file, or the offer while there is no file; the info button has the rest. What belongs to a row and is long (the tracks of an album in the queue) is folded away until asked for.
- **The full player shows the cover, what plays, the seek bar and the buttons.** Volume is in the player bar only. The quality has a line of its own under the buttons.
- **The full player is a page of its own** (`FullPlayer.tsx`): the UltraBlur and accent of what plays, whatever page is open, under the same content layer as a page, so the same cover gives the same colours. Its sizes follow the height of the window (cover, title, seek bar, buttons), and one tint of the accent marks the play button.
- **The active search box has a line in four colours** (`searchUnderlineGradient`): those of the logo, or the corners of the artwork the page shows, adjusted like an accent. It is the only place with more than one accent.
- **Accents made from artwork are adjusted before use** (`getArtworkBrand`): the hue comes from the cover, lightness and vividness from us. A fill is at least 3:1 on the page and its label 4.5:1 on the fill, in dark and light; `ultraBlurContrast.test.ts` checks this with difficult covers.
- **Chrome is one surface.** The player bar runs over the full width, beneath the navigation pane, so app bar, pane and player are one frame around the content. They show the same base under the same fill, in every theme and on every artwork. A bar that content scrolls beneath shows that content blurred and faintly, never a tint of its own. What floats above the page (menus, flyouts) is a step lighter.
- **Fluent UI React has no Mica or Acrylic**; these are Windows materials. Everything here is theme tokens and CSS around unchanged Fluent components.
- **One blur per stack.** At most one `backdrop-filter` between the viewer and the base at any pixel (chrome *or* a flyout, never acrylic on acrylic); cards use plain alpha fills, never blur. UltraBlur is a pre-blurred image/canvas, not a live `backdrop-filter` over content.
- **Performance budget**: measure scroll on the 168k fixture library page (Chrome performance panel or `requestAnimationFrame` frame times) with and without materials; no regression >10% in p95 frame time; document numbers in the PR.
- **Fallbacks**: `@supports not (backdrop-filter: blur(1px))`, `prefers-reduced-transparency: reduce`, and `forced-colors: active` → Solid row of the table. `prefers-reduced-motion` → no UltraBlur crossfade (instant swap).
- **Contrast**: body text ≥4.5:1 and UI strokes ≥3:1 against the worst case of each material (check over bright and dark artwork).
- **Strokes** are 1px (`strokeWidthThin`); elevation is expressed by stroke + shadow together, as in Fluent.
- **Corners**: controls and small cards 4px; overlays, dialogs, large cards, content region 8px.

## Review checklist (PR must include)
- Per-surface table: surface → token row used.
- Before/after screenshots: library, home, settings, artist, album; dark + light; 390px + 1440px.
- Fallback screenshots (reduced transparency) and perf numbers.
- No stacked blurs; no raw colours in components; Fluent v9 components unchanged in behaviour.
