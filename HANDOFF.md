# Session Handoff

- **Issue**: #262 (S5: neutral Fluent base, artwork-only UltraBlur with crossfade, one Mica/Acrylic material system).
- **Branch**: `agent/issue-262` (PR #270)
- **Done**:
  - No default palette: `getThemeDefaultColors` deleted. `UltraBlurContext.colors` is `null` unless an artwork page (artist, album, video, via `useArtworkBrandColor`) has claimed the ambience (`claimAmbience`). Pages no longer call `setArtwork(undefined)`. Neutral pages show `colorNeutralBackground3`.
  - Crossfade: `ultrablur/useUltraBlurLayers.ts` keeps a layer stack. A new palette fades in over the old one (artist → album holds the artist bake until the album's is ready); `null` fades out to neutral; reduced motion swaps instantly. The header repaints the same layers clipped (`clip-path`), so it fades with the base. The `background-attachment: fixed` header copy is gone.
  - Materials in `theme/materials.ts`: `layerSurfaceStyles` (solid Background1 + stroke; `components/ui/layerSurfaceStyles.ts` deleted, `colorLayerFill` token removed), `acrylicSurfaceStyles` + `acrylicTokens` + theme tokens `colorAcrylicLuminosity` / `colorAcrylicTint`. Acrylic is applied to menus, popovers and listboxes (static rules by `fui-` class), the overlay nav pane and the search flyout. A transient surface opened over another one goes solid (`:has` rule). Dialogs stay solid. Poster cards, skeletons and the manual-import shells are solid now.
  - Light `colorBrandForeground1` is `brand[70]` (orange `brand[80]` was 4.26:1 on Background3).
  - Plan doc §6.1 / §6.6 / §6.7 rewritten with the per-surface table.
- **Verified**: `yarn ci`; vitest `ultrablur/ambience.test.tsx` (crossfade, hold, no stale palette, reduced motion) and the extended `ultraBlurContrast.test.ts`; Playwright `materials.spec.ts` (one blur with a menu open, fade-out sampled per frame, reduced-transparency and forced-colors fallbacks) against the built server with stubbed APIs. Scroll sample before/after and screenshots in `docs/design-reference/materials-s5/` (numbers in the PR).
- **Not done / open for PO**:
  - Video detail pages also show UltraBlur (they claimed it before). The issue lists artist/album only; drop the claim in `VideoPage` if that is wanted.
  - Album track lists still sit directly on the UltraBlur (Plexamp style), not on a card; Foreground1/2 are contrast-gated there.
  - Acrylic on `PopoverSurface` also covers Fluent popovers used inline in pages; check for any that should stay solid.
- **Live-verified**: not live-verified (cloud runner, no LAN container).
