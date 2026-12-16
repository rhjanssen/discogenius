# Session Handoff

- **Issue**: #255 (S2: UI foundations + shell, Fluent plan U1 + U2).
- **Branch**: `agent/issue-255`
- **Done**:
  - U1: `hooks/useBreakpoint.ts` (WinUI 641 / 1008 px; replaces Layout's 1024 and `useDashboardDesktop`'s 960). One custom theme token `colorLayerFill` (`theme/theme.ts`, Background1 at 85 % light / 70 % dark) behind `components/ui/layerSurfaceStyles.ts`. `glassSurfaceStyles` / `glassButtonStyles` deleted (22 importing files → 0); `backdropFilter` 32 uses in 15 files → 0. The `UltraBlurBackground` in `Auth.tsx` is gone; Layout owns the only one. Reduced-transparency / forced-colors: bitmap hidden, flat Background2 base, layer token opaque (`index.css`). Contrast test `ultrablur/ultraBlurContrast.test.ts` uses the bake's own wash math (`ultraBlurWashExtremes`).
  - U2: `AppNavDrawer.tsx` now holds the inline/overlay `NavDrawer` (280 px) and `AppNavRail` (52 px, icons + tooltips); `navRoutes.ts` has the single nav tree. Header: Back when `history.state.idx > 0`, search always visible from medium, icon + full-width search at compact, scrim over a fixed-attachment copy of the UltraBlur bitmap. Placeholder routes (Wanted, Discover, Playlists) and `PlaceholderPage.tsx` removed. Badges: queue count, unmapped count and a health dot from new `GET /api/v1/system/status/badges` (cached health snapshot + one COUNT).
  - Screenshots: `docs/design-reference/shell-u2/` (light/dark × compact/medium/expanded, `/settings`).
- **Verified**: `yarn ci`; Playwright `shell-navigation`, `navigation`, `accessibility` specs (18/18, incl. axe at three widths) against the built server with stubbed APIs.
- **Not done / open for PO**:
  - Custom `DataGrid` keeps its private 767 px query (U6 deletes the grid).
  - Page title in the header on detail pages (doc §4.1) not added; not in the issue's criteria.
  - Rail opens a section's first page; WinUI would show a flyout of sub-items. Decide if wanted.
- **Live-verified**: not live-verified (cloud runner, no LAN container).
