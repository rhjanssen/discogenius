# 3.0 UI plan: native Fluent 2, UltraBlur as the material

Scope: the frontend in `app/`. This plan is about **how** the 3.0 UI looks and behaves. **What**
the pages contain, and in which order, is in the product vision
(`docs/design-review/2026-12-product-vision.md`, [PR #219](https://github.com/rhjanssen/discogenius/pull/219):
§3 IA, §4 wireframes, §5 surface). The decisions doc
([2026-12-decisions.md](../design-review/2026-12-decisions.md)) is binding: Fluent UI v9 only,
keep UltraBlur, a Plex/Plexamp feel, deletion first.

Method: native Fluent 2 / WinUI 3 conventions first, for every layer. Then UltraBlur replaces
Mica and Acrylic as the material. Only after that do we borrow specific patterns from Lidarr,
Aurral, Jellyfin and Plexamp (§7).

Sources:
- The `.ref_fluentui`, `.ref_lidarr`, `.ref_aurral` and `.ref_jellyfin` checkouts were **not
  present** on the machine this was written on.
  - Fluent 2 and WinUI 3 guidance comes from the published Fluent 2 design system and the
    Windows app design guidelines, as known to the author. Check component availability
    against `.ref_fluentui/packages/react-components/` before building.
  - Reference-app patterns come from the existing reviews: the vision §3–§4 and
    [2026-12-ux-architecture-comparison.md](../design-review/2026-12-ux-architecture-comparison.md),
    which cite `.ref_*` file:line. They also come from general knowledge of those apps.
- Plexamp references: the two screenshots in [`docs/design-reference/plexamp/`](../design-reference/plexamp/).
- Current-app findings come from reading `app/src` at 735a9d9d.

---

## 0. What exists today

| Concern | Today | File |
|---|---|---|
| Stack | React 18, Vite, `@fluentui/react-components` 9.73 (lockfile), `@fluentui/react-icons`, TanStack Query, `hls.js`. No other UI library. | `app/package.json` |
| Routes | All routes are in `App.tsx:60-215`, lazy-loaded, inside `AppBootstrapGate` → `Layout`. `/wanted/missing`, `/wanted/upgrades`, `/discover` and `/playlists` are `PlaceholderPage` stubs. `/unmapped`, `/activity/queue` and `/activity/history` are all the same `Dashboard` with a different `initialTab`. | `app/src/App.tsx`, `components/navRoutes.ts` |
| Shell | `Layout.tsx` (461 lines): a header with `Hamburger`, logo and `GlobalSearch`, then `AppNavDrawer` (a Fluent `NavDrawer`, `inline` at ≥1024 px and `overlay` below) and `<main>`. The UX audit's "icon-only top bar" is gone. | `components/Layout.tsx`, `components/AppNavDrawer.tsx` |
| Breakpoints | Four, with no shared hook: 640 (Layout `makeStyles`), 767 (`DataGrid` private `useMediaQuery`), 960 (`hooks/useDashboardDesktop.ts`), 1024 (`Layout.tsx:29`). | — |
| Theme | One `FluentProvider` in `providers/FluentThemeProvider.tsx`. Custom brand ramps (Orange default, plus Purple, Blue, Teal) are in `theme/theme.ts`. A vendored theme-designer port in `theme/fluentThemeDesigner/` builds a brand ramp **from the current artwork** (`useArtworkBrandColor` → `DynamicBrandProvider`), so the whole app's accent changes per page. | `providers/`, `theme/` |
| UltraBlur | Client-side. Four corner colours are sampled from the hero image and baked into a PNG on a canvas (`renderUltraBlurBitmap.ts`). It is shown full-viewport as `background-image` with a cross-fade and no live blur. It is mounted in `Layout.tsx:389`, and again in `Auth.tsx:1266`. | `app/src/ultrablur/`, `providers/UltraBlurProvider.tsx`, `hooks/useUltraBlurHero.ts` |
| "Glass" | `glassSurfaceStyles` / `glassButtonStyles` are used in 22 files, and `backdropFilter` appears 31 times. Cards use alpha backgrounds so the blur shows through (`cards/cardStyles.ts:15`). | `components/ui/` |
| Collections | A custom `components/DataGrid/DataGrid.tsx` (688 lines, not Fluent's), `cards/MediaCard`, `TrackList` (1,198), `VideoGrid`. No virtualization; infinite scroll with `IntersectionObserver` (`hooks/useInfiniteScroll.ts`). | `components/` |
| Player | No global player. `ui/AudioPlayer.tsx` is rendered inside `TrackList.tsx:1130`, and `VideoPage` uses `hls.js` directly. | — |
| Large pages | `AlbumPage` 2,123 lines, `ArtistPage` 2,022, `Library` 1,841, `Auth` 1,705, `QueueTab` 1,682, `LoadingSkeletons` 1,369, `GlobalSearch` 966. | `app/src/pages/` |
| Already removed | `LibraryMaintenancePanel` (only a test reference remains in `Dashboard.test.tsx`). | — |

---

## 1. Fluent 2 / WinUI 3 principles we design by

These are the native rules. Every later section applies them.

1. **Content first, chrome quiet.** WinUI pages put the content on a calm base, with the
   navigation pane and title bar receding. For us the artwork and the discography are the
   content. Chrome uses neutral tokens, subtle fills and few borders.
2. **Layering, not boxes.** WinUI has a *base layer* (the window material) and a *content
   layer* (a slightly lighter fill with a 1 px card stroke), plus elevated *transient*
   surfaces (flyouts, dialogs) that have a shadow. Hierarchy comes from these layers and from
   typography, not from nested borders and cards inside cards.
3. **Adaptive, one design.** NavigationView changes mode by window width: expanded pane,
   compact icon rail, or minimal (hamburger). Content reflows on a 4 px grid. One codebase
   serves phone and desktop.
4. **Familiar controls behave natively.** Use the stock control for the job: InfoBar for a
   persistent status, ContentDialog for a blocking decision, Flyout for a light choice,
   CommandBar for page actions, TeachingTip for a one-time hint. Keyboard, focus and
   screen-reader behaviour come with the control.
5. **Calm motion with a purpose.** Entrance and connected animations explain where something
   came from: a poster grows into a hero. Durations and easing come from tokens, and motion
   is off under `prefers-reduced-motion`.
6. **Accessible by default.** Text contrast of at least 4.5:1, high-contrast (forced-colors)
   support, visible focus, and tooltips as labels on icon-only buttons.

### WinUI → Fluent UI v9 (web) mapping

| WinUI 3 | Fluent v9 | Use for |
|---|---|---|
| NavigationView (Left / LeftCompact / LeftMinimal) | `NavDrawer` + `NavCategory`/`NavSubItem` + `Hamburger`. v9 does not ship a compact icon rail as a mode; verify in `.ref_fluentui/packages/react-components/react-nav`, else build a rail from `NavItem` icons with `Tooltip` labels | App navigation |
| TitleBar with AutoSuggestBox | Header row + `SearchBox` + `Popover` results | Global search and add |
| CommandBar | `Toolbar` (+ `Menu` overflow) | Page and selection actions |
| InfoBar | `MessageBar` | Paused downloads, provider sign-in, health problems |
| ContentDialog | `Dialog` | Destructive or blocking decisions only |
| Flyout / MenuFlyout | `Popover` / `Menu` | Row actions, filters, quick choices |
| TeachingTip | `TeachingPopover` | First-run hints (add artist, connect provider) |
| SettingsCard / SettingsExpander (Windows 11 Settings) | `Card` rows + `Switch`/`Dropdown`, `Accordion` for groups | Settings |
| GridView | CSS grid of `Card`, virtualized | Poster grids |
| ListView / ItemsView | `List` (react-list) or `DataGrid`, virtualized | Track lists, queue, history |
| BreadcrumbBar | `Breadcrumb` | Artist › Album › Edition |
| SelectorBar / Pivot | `TabList` | Page sub-views |
| SplitView pane | `InlineDrawer` / `OverlayDrawer` | Manage editions, Now Playing, details panes |
| ProgressRing / ProgressBar | `Spinner` / `ProgressBar` | Download and command progress |
| Skeleton loading | `Skeleton` + `SkeletonItem` | Replaces the 1,369-line `LoadingSkeletons.tsx` |

---

## 2. Strategy plane

Who it is for, and why: see vision §1. For the UI, that means four jobs, in order:

1. **See the state of my library at a glance**: owned, missing, upgrading, Atmos, video.
2. **Add music in one click** (decisions §6) and trust that it will arrive.
3. **Understand why something did not arrive** without reading logs (UX audit §1–§2).
4. **Enjoy the library**: browse, preview, play (decisions §11).

UI success measures. These are proposals, measured on the LAN container with Bastille and
Bakermat:

| Measure | Target |
|---|---|
| Artist and album pages paint from cache | < 300 ms |
| Artist and album pages fully loaded | < 1 s, depending on #235 PR 1 |
| Clicks from search to "artist followed" | 1 |
| Every wanted item shows a reason | 100 % of wanted items |
| Requests per minute on an idle page | ~0 (vision S15) |
| Text contrast over UltraBlur, both themes | ≥ 4.5:1 |

---

## 3. Scope plane: what stays, changes, goes

Deletion first (decisions §3). The vision §2 and §10 inventory is authoritative. These are the
UI-specific consequences:

| Item | 3.0 |
|---|---|
| `PlaceholderPage` routes (Wanted, Discover, Playlists) | **Remove** until each page ships (vision §3.1 rule: a nav item exists only when its page exists). |
| `Dashboard` serving three routes through `initialTab` | **Split** into Activity → Queue and Activity → History, and Library → Unmapped (vision S16, S19). |
| Global "glass" styles (22 files) and 31 `backdropFilter` uses | **Remove.** They are replaced by the layer tokens in §6.1. |
| `LoadingSkeletons.tsx` (1,369 lines) | **Replace** with Fluent `Skeleton` compositions per template (§5). |
| Custom `DataGrid` | **Replace** with Fluent `DataGrid` (keyboard model, `aria-sort`), with virtualization where row counts need it (queue, history, tracks). |
| Inline row `AudioPlayer` | **Replace** with a global player bar and a Now Playing drawer (vision §4.12, S23). |
| Artwork-driven global brand ramp | **Change**: scope it to the hero and the player (§6.2). *PO decision.* |
| Second `UltraBlurBackground` in `Auth.tsx` | **Remove.** One background, owned by the shell. |
| Four breakpoints | **One** `useBreakpoint()` with WinUI's thresholds (§4.2). |
| `title=` tooltips (117 in the UX audit) | **Replace** with `Tooltip`, using `relationship="label"` on icon-only buttons. |
| Settings Nav/Menu split (`SettingsPage.tsx:157`, `:515`) | **Keep** the structure. Restyle as Settings cards (§5, template D). |

---

## 4. Structure plane

### 4.1 Information architecture

Use the vision §3.1 nav tree unchanged:

- **Library**: Artists, Albums, Tracks, Videos, Unmapped
- **Discover**, when enabled and shipped
- **Lists**, when shipped
- **Wanted**: Missing, Upgrades
- **Activity**: Queue, History
- divider
- **Settings**
- **System**: Status, Tasks

Native rules that apply on top of it:
- **Selection follows the route**, including detail pages: `/artist/:id` keeps Library
  selected. `resolveActiveNav` already does this and stays.
- **Back.** WinUI shows a back button in the title bar when navigation history exists. Add a
  back chevron to the header on detail pages. This matches Plexamp (`<` top-left in both
  screenshots). Browser back still works.
- **Page title in the header on detail pages**, centred and small (Plexamp), with the large
  title in the hero. On collection pages the large title is the page's `h1` at top-left
  (WinUI page header).
- **Search lives in the title bar**, always visible from the medium width up. On compact
  widths it collapses to an icon that opens a full-width search.
- **Badges on nav items**: queue count, unmapped count, and a health dot on System. The data
  must come from a cheap counter endpoint, never from the full status endpoint (UX audit §2).

### 4.2 Adaptive layout (one hook)

`useBreakpoint()` returns `compact | medium | expanded`, using NavigationView's thresholds:

| Width | Mode | Nav | Page padding | Grid columns (posters) |
|---|---|---|---|---|
| < 641 px | compact | Minimal: hamburger opens an `OverlayDrawer` | 16 px | 2–3 |
| 641–1007 px | medium | Compact rail (icons + tooltips) | 24 px | 4–5 |
| ≥ 1008 px | expanded | Inline `NavDrawer`, 280 px, collapsible to rail | 24–36 px | auto-fill, min 160 px |

This replaces 640/767/960/1024. The player bar spans the full width under the nav and
content at every size.

### 4.3 Interaction conventions

- **Primary page actions** go in a `Toolbar` at the top-right of the page header, with at most
  3 visible and the rest in overflow. Examples:
  - artist: Follow / Monitor, Refresh, Search provider;
  - album: Monitor, Download missing, Manage editions.
- **Row actions** appear on hover or focus, plus a persistent `…` overflow (Plexamp's track
  rows end with a kebab). Touch has no hover, so the overflow is always visible on touch.
- **Selection mode**: a checkbox column appears when you select the first item, and a
  contextual `Toolbar` replaces the page toolbar (WinUI's list selection pattern; Lidarr's
  mass editor). `LibrarySelectionBar` already exists; restyle it.
- **Status that blocks work** uses an inline `MessageBar` where it blocks: the queue, the
  album, the provider card. Toasts are only for transient success (UX audit §6).
- **Destructive actions** use a `Dialog` that states exactly what is deleted ("3 files on
  disk"). Reversible actions run immediately with an Undo toast.

### 4.4 Key flows

The vision §3.3 defines F1–F9: add artist, follow a list, import, upgrade, and the rest.
The UI-specific notes:
- **F1, add an artist**: a `+` on the search result calls the follow endpoint with defaults.
  The result row switches to "Following" in place. A `TeachingPopover` appears once, saying
  where to change defaults.
- **Why is it missing**: from any wanted album or track, one click opens an `InlineDrawer` with
  the reason (no plan, unavailable, queued, failed N×, provider sign-in held) and the fix
  action.

---

## 5. Skeleton plane: four page templates

The vision §4 has per-page ASCII wireframes and item order. Build each page from one of four
templates, so pages stop growing their own layouts. This is how the 2,000-line page files get
split: template, then sections, then components.

**A. Hero detail** (Artist, Album, Video, Now Playing)

```
┌ header: ‹ back    Page title (small, centred)              [search]        ┐
│ HERO  (UltraBlur shows through; no card)                                  │
│ [art 240px]  Title (LargeTitle)                                           │
│              Artist · Year · type · edition chip                          │
│              ( ▶ )  [Monitor] [Download missing]  …        13 tracks · 60 min│
├───────────────────────────────────────────────────────────────────────────┤
│ CONTENT LAYER (layer fill, 8 px radius, starts below the hero)            │
│  TabList: Tracks | Editions | Files | Details                             │
│  rows ...                                                                 │
│  footer: Label – Year                          [ALAC 44.1/16]  [Atmos]    │
└───────────────────────────────────────────────────────────────────────────┘
```

- **Artist variant**: a full-bleed photo hero with the name at bottom-left and the actions
  under it. Below are sections ("Albums", "EPs & Singles", "Live", "Videos"), each a
  horizontal poster row with the year range right-aligned and "See all". This is the Plexamp
  artist screenshot.
- The **followed / second-order / catalogue** state shows as one chip in the hero, plus the
  primary action (vision §4.2). The layout is the same for all three states.

**B. Collection** (Library tabs, Wanted, Activity, Unmapped, Discover)

```
h1 Title            [view: grid|list|table] [sort] [filter]   [primary]  …
MessageBar (only if something blocks this page)
summary strip: counts as quiet text, not cards
grid / virtualized list / DataGrid
```

**C. Overlay pane**: Manage editions, track info, why-missing, Now Playing on compact
widths. An `OverlayDrawer` from the right, 480 px, full-screen on compact.

**D. Settings and System**:
- the page `h1`;
- grouped Settings cards: icon, title, a description in `Caption1`, and the control on the
  right;
- expanders for advanced groups;
- a sticky "Save / Discard" `MessageBar` when there are unsaved changes.

Status uses the same rows, with problems first and passing checks folded away (already done
in `StatusPage`).

---

## 6. Surface plane

### 6.1 Materials: neutral base, artwork UltraBlur, graded translucency, Acrylic chrome

Normative spec: `docs/design/materials-and-layering.md`. S5 (#262) implements it. The
`--dg-*` custom properties are generated per theme in `theme/theme.ts`
(`getMaterialPalette`, `buildMaterialCss`), and the shared styles and rules are in
`theme/materials.ts`. Values are WinUI's, written as colour @ alpha (D = dark, L = light).

| Surface | Spec row | Token | Fill D / L | Stroke | Shadow | Radius |
|---|---|---|---|---|---|---|
| Base: Library, Activity, Settings, System, Auth | Page base (neutral) | `--dg-fill-base` | `#202020` / `#F3F3F3` | none | none | 0 |
| Base: artist, album, video | Page base (artwork) | UltraBlur over `--dg-fill-base`, 400 ms crossfade | bake | none | none | 0 |
| Content region beside the pane | Layer | `--dg-fill-layer` | `#3A3A3A` @30 % / `#FFFFFF` @50 % | CardStroke top and left, where it meets the chrome | none | 8 px top-left beside pane/rail (the cut-out takes the pane's fill) |
| Poster cards, settings groups, stat/queue cards, empty states, Status card | Card | `--dg-fill-card`, `--dg-stroke-card` | `#FFFFFF` @5 % / @70 % | `#000000` @10 % / @6 % | `shadow2` on posters | posters 4 px, groups 8 px |
| Download/activity lists, import table, list skeletons | Card secondary | `--dg-fill-card-secondary` | `#FFFFFF` @3 % / `#F6F6F6` @50 % | CardStroke | none | 4–8 px |
| Poster hover | Card tertiary | `--dg-fill-card-tertiary` | `#FFFFFF` @7 % / `#FFFFFF` | CardStroke | `shadow8` | 4 px |
| Row hover, nav items, menu items | Subtle | `--dg-fill-subtle-hover` / `-pressed` | `#FFFFFF` @6 / 4 % / `#000000` @3.7 / 2.4 % | none | none | 4 px |
| Header | Acrylic chrome | `--dg-material-acrylic-filter`, `-luminosity`, `-tint` | D: `blur(30px) contrast(50%) brightness(35%) saturate(300%)`, lum `#2C2C2C` 38 %, tint 15 % / L: `blur(30px) saturate(125%)`, lum `#FCFCFC` 89 %, tint 0 % | none beside the pane (the content layer's CardStroke is the edge); compact: `--dg-stroke-surface` `#757575` @40 % bottom | none | 0 |
| Inline nav pane, rail | Acrylic chrome, no backdrop filter (deviation) | `--dg-material-acrylic-pane-luminosity`, `-tint` | lum `#2C2C2C` 50 %, tint 15 % / lum `#FCFCFC` 50 % | none (content layer's CardStroke) | none | 0 |
| Overlay pane, menus, popovers, listboxes, toasts, search flyout | Acrylic transient | as the header, 2 % grain | as the header | `--dg-stroke-flyout` `#000000` @20 % / @6 % (overlay pane: SurfaceStroke) | `shadow16` | 8 px |
| Tooltips | Acrylic fallback (deviation) | `--dg-material-acrylic-fallback` | `#2C2C2C` / `#F9F9F9` | SurfaceStrokeFlyout | `shadow8` | 8 px |
| Dialogs | ContentDialog | `--dg-fill-solid-base` | `#202020` / `#F3F3F3` | SurfaceStroke | `shadow64` | 8 px |
| Behind a dialog | Smoke | `--dg-fill-smoke` | `#000000` @30 % | — | — | — |

Fallbacks: `prefers-reduced-transparency: reduce` flattens every translucent fill onto
the solid base (for example Card D becomes `#2B2B2B`), hides the UltraBlur bitmap, and
gives Acrylic its fallback colour. `@supports not (backdrop-filter: blur(1px))` also gives
Acrylic its fallback colour. `forced-colors: active` uses `Canvas` with a `CanvasText`
stroke and no blur.

Rules:
- **No default palette.** `UltraBlurContext.colors` is `null` unless an artwork page has claimed the
  ambience (`useArtworkBrandColor` → `claimAmbience`) and its artwork palette is known. Artist →
  album holds the artist palette until the album's is ready; leaving for a neutral page fades out.
- **Acrylic keeps the backdrop hue.** WinUI's luminosity layer is a luminosity *blend*: it sets
  the backdrop's luminance and keeps its hue. A `mix-blend-mode: luminosity` layer cannot do that
  here: the header is sticky, so it is its own stacking context, and a blend inside it only sees
  the header itself (checked in Chromium: the result was the plain fill). Dark Acrylic does the
  same work with backdrop filters instead: `contrast(50%) brightness(35%)` pins any backdrop into
  sRGB 26–76 and `saturate(300%)` gives back its hue, so the luminosity fill can be 38 % rather
  than 96 %. Over a blue UltraBlur (rgb(20, 52, 80)) the chrome is about rgb(26, 38, 48), not
  grey. Light Acrylic keeps WinUI's plain recipe; its light backdrops have little hue to keep.
  The unblurred pane has only the base or the bounded UltraBlur wash beneath it, so it takes a
  50 % luminosity fill gated over every wash.
- **One blur per stack, enforced page-wide.** While any transient surface is open, the header
  turns solid (Acrylic fallback), because its thin luminosity fill needs the filter to keep text
  legible over content. A transient opened over another one is solid. So
  the page has at most one `backdrop-filter` at any time (`e2e/tests/materials.spec.ts`).
  The header's Acrylic sits on a backdrop child, not on `<header>`, so the search flyout inside
  the header is not nested in a backdrop root.
- **Deviations from the spec**: the inline pane and rail take the Acrylic fills without
  `backdrop-filter`. Only the base is ever beneath them, and it is already flat or pre-blurred,
  so a blur changes nothing visible. Measured, the blur cost the scroll ~3 ms a frame alone and
  ~9 ms together with the header's. Tooltips use the solid Acrylic fallback, because Fluent keeps
  label/description tooltips in the DOM while hidden, so `:has` cannot tell an open one, and
  most tooltips sit on Acrylic chrome. Light Acrylic luminosity is 89 %, not ~85 %, because at
  85 % `colorNeutralForeground3` over a black poster is 4.09:1 (89 %: 4.51:1).
- **Content edge** (WinUI NavigationView): beside the pane or rail the content layer has CardStroke
  on its top and left edges and an 8 px top-left corner. The header and pane are one chrome
  surface with no inner strokes there; in compact (no pane) the header keeps its SurfaceStroke.
- **UltraBlur rasters once.** A layer whose only paint is one image is composited as that image, so
  the compositor rescaled the 480 × 270 bitmap to the viewport on every frame the header's
  backdrop was re-read: album p95 16.8 → 33.4 ms on one CPU in software compositing. Each
  UltraBlur layer carries a second, empty background (`linear-gradient(transparent, transparent)`)
  so Chromium rasters the scaled bitmap into tiles once.
- **One `UltraBlurBackground`**, owned by the shell. Pages only declare their artwork.
- **Contrast gate** (`ultraBlurContrast.test.ts`, `theme.test.ts`): Foreground1–3 and
  BrandForeground1 ≥ 4.5:1 on the base, the layer and every card fill, over the neutral base and
  over worst-case UltraBlur palettes. Foreground1–3 also on blurred Acrylic (modelled filters)
  over black, white and saturated backdrops, and on the unblurred pane over the base and every
  UltraBlur wash, including the grain. Dark chrome over a blue wash must keep the hue. Control strokes (`colorNeutralStrokeAccessible`,
  `colorStrokeFocus2`) ≥ 3:1 on the base, the layer and the cards. Card and surface strokes are
  WinUI's decorative edges (~1.2:1) and are not gated. Brand text on a hovered list row is
  4.37–4.49:1 and is not gated. Dark `colorBrandForeground1` is `brand[120]`, one step lighter
  than before, so it passes on the lighter WinUI card fills.

### 6.2 Colour and accent

- **App accent stays the Discogenius brand ramp** (Orange, `theme/theme.ts`). It is used for
  nav selection, focus and primary buttons everywhere. In WinUI the accent is a system-level
  constant. It should not change when you open an album.
- **The artwork accent is scoped.** The ramp from `useArtworkBrandColor` applies only inside
  the hero and the player, through a nested `FluentProvider`. The hero's play button takes the
  album colour (Plexamp's orange-red play button on the Symphonicities page). The rest of the
  app stays on the brand accent. *This is a PO decision: today the whole app re-tints.*
- **The status colour language** (vision §5) is used identically everywhere, as `Badge`
  appearance `tint`, not filled:
  - owned = success
  - monitored and missing = warning
  - unavailable = subtle danger
  - not monitored = neutral
  - Atmos = accent

### 6.3 Typography

The Fluent 2 type ramp through the v9 text components, with no custom font sizes:

| Use | v9 component |
|---|---|
| Hero title | `LargeTitle` (40) |
| Page `h1` | `Title2` (28) or `Title3` (24) |
| Section header ("Albums") | `Subtitle1` (20) |
| Row primary text | `Body1` (14) |
| Row secondary text (duration, year) | `Caption1` (12) in `colorNeutralForeground3` |
| Numbers (track numbers, durations, counts) | tabular figures (`font-variant-numeric: tabular-nums`) |

### 6.4 Geometry, spacing, elevation

- Spacing comes from the v9 spacing tokens on a 4 px grid. Section gaps are
  `spacingVerticalXXL`, and row padding is `spacingVerticalS` / `spacingHorizontalM`.
- Corner radii:
  - controls: `borderRadiusMedium` (4 px);
  - cards, layer and drawers: `borderRadiusXLarge` (8 px);
  - album art: 4 px;
  - artist images: circular in lists only.
- Elevation:
  - the layer surface has a stroke and no shadow;
  - posters get `shadow4` on hover;
  - flyouts use `shadow16`;
  - dialogs and drawers use `shadow28`/`shadow64`.

### 6.5 Iconography and imagery

- Fluent System Icons: Regular at rest, Filled for the selected state (`bundleIcon`). The nav
  uses 20 px icons, toolbars 20 px, and dense rows 16 px.
- Posters are square for albums and 16:9 for videos. Under the image go the title (`Body1`,
  one line, ellipsis) and the year (`Caption1`). This is the Plexamp poster rows.
- Quality goes on **one quiet chip per album** (`ALAC 44.1/16`, `FLAC 24/96`, `Atmos`) in the
  album footer, as in Plexamp, not on every row. Per-track quality appears only when it
  differs from the album.

### 6.6 Motion

- Use the Fluent motion tokens only (`durationNormal`, `curveDecelerateMid`).
- A page entrance is a 4 px slide-up with a fade.
- Poster to hero uses a connected animation through the View Transitions API where it is
  supported, and an instant change elsewhere.
- UltraBlur cross-fades in from and out to the neutral base, and between artworks, in 400 ms
  (`durationSlower`, `curveEasyEase`; spec: 300–400 ms).
- Under `prefers-reduced-motion`, nothing moves (already respected in `index.css`).

### 6.7 Performance budget (surface)

- `backdrop-filter` only on Acrylic chrome and transient surfaces, and only one at a time (§6.1).
- Virtualize any list or grid that can pass 200 items: library grids, tracks, queue, history.
- Images use the existing `/media-cover` size variants: grid 250 px, hero 500–1000 px.
- The UltraBlur bake stays at most one per artwork per theme (it is memoised today).

---

## 7. Borrowed patterns (after the native base)

These are added only where Fluent has no native answer, mapped to v9 components.

**Plexamp** (screenshots in `docs/design-reference/plexamp/`):
- An artist hero with full-bleed photography and the name at bottom-left. Under it, a round
  play button plus icon actions (download, radio, more).
- Album sections as horizontal poster rows, with the year range at the far right of the
  section header ("1991 – 2021").
- Album page: art at left, `LargeTitle`, then artist and year. A round play button in the
  album colour. "13 tracks – 60 minutes" right-aligned above the list. Two-line track rows
  (title, then duration under it) with the kebab at the far right. A footer with "Label –
  Year" and a codec chip.
- Popularity markers (flame icons) in a leading gutter. **For us**: the leading gutter shows
  the file state instead (owned / missing / downloading). Popularity comes from ListenBrainz
  later (decisions §8).

**Lidarr** (vision §3.1, comparison §2):
- Wanted → Missing and Upgrades as tables, each with a reason column and a bulk "Search
  selected".
- Activity → Queue with stage pills, and History with event filters.
- System → Tasks with Scheduled and Queued lists, and Run now.
- A view toggle (poster / overview / table) on Library. Keep this: `viewMode` already exists in
  `Library.tsx:311`.
- Mass editor selection mode (§4.3).
- An A–Z jump bar on long artist lists (expanded width only).

**Aurral** (vision §4.8, §4.12; [aurral deep dive](../design-review/2026-12-aurral-deep-dive.md)):
- One-click `+` on every catalogue item.
- Discover sections as poster rows (fresh releases, popular, popular in genre).
- A global player bar with a client-side queue in `localStorage`, Media Session API and
  keyboard shortcuts.

**Jellyfin** (general knowledge; no local checkout):
- Home-style rows per library ("Recently added", "Recently imported") as the Library
  landing. This replaces any stats-card dashboard.
- An "Identify" flow for a wrong match: a dialog to search the catalogue and pick. Map it to
  our manual edition pick and unmapped import.
- Per-library sections for Stereo, Spatial and Video, as Jellyfin separates libraries.

Do **not** borrow:
- Lidarr's dense cell borders and its own CSS framework;
- Aurral's non-Fluent components;
- Jellyfin's custom theming system;
- Plexamp's non-standard controls where Fluent has a native one (sliders, menus).

---

## 8. Rollout

Each step is one PR and maps to vision slices. Do them in this order:

| # | Step | Acceptance | Vision |
|---|---|---|---|
| U1 | **Foundations**: `useBreakpoint`, layer token, scrim, remove glass styles and `backdropFilter`, one `UltraBlurBackground`, reduced-transparency fallback, contrast test | 0 `backdropFilter`, 0 glass-style imports. Contrast test green. Visual check in both themes. | §5 |
| U2 | **Shell**: NavigationView-style adaptive nav (minimal / rail / expanded), header with back and search, no placeholder routes | Nav e2e at three widths. Every nav item lands on a real page. | S14 |
| U3 | **Templates**: build A–D as layout components with `Skeleton` states; delete `LoadingSkeletons.tsx` | Pages render through templates. Old skeleton file deleted. | — |
| U4 | **Album page** on template A (Plexamp layout, editions drawer) | Page file under about 600 lines. Time to full paint measured. | S22 |
| U5 | **Artist page** on template A, one layout for all three states | Same as U4 | S21 |
| U6 | **Activity and Wanted** on template B, Fluent `DataGrid` virtualized; custom `DataGrid` deleted when its last user moves | Queue p95 measured. No custom grid left. | S16, S18 |
| U7 | **Global player** and Now Playing drawer (template C, UltraBlur) | Playback survives navigation. Inline player deleted. | S23 |
| U8 | **Scoped artwork accent** (if the PO agrees) | App accent constant across pages; hero accent follows artwork | — |

Prerequisites from outside the UI:
- the fast endpoints (#235 PR 1, vision S6);
- one live-update channel (vision S15).

U4–U6 should not start before them, or the new pages inherit the old latency.
