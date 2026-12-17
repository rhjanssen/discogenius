# Session Handoff

- **Issue**: #262 (S5: neutral base, artwork-only UltraBlur with crossfade, one material system).
- **Branch**: `agent/issue-262` (PR #270), `main` merged in (spec `docs/design/materials-and-layering.md`).
- **Done (spec conformance round, PO + Gemini review on #270)**:
  - Token layer: `getMaterialPalette` / `buildMaterialCss` in `theme/theme.ts` emit `--dg-fill-*`,
    `--dg-material-acrylic-*`, `--dg-stroke-*` per theme (WinUI values). They are flattened onto
    the solid base under `prefers-reduced-transparency`. Components use `materialTokens`.
  - Neutral base `#202020` / `#F3F3F3`. The content region beside the pane is LayerFill, with
    an 8 px top-left corner.
  - Cards (posters, settings groups, stat/queue cards, Status) use Card fills; lists, tables and
    list skeletons use Card secondary; poster hover uses Card tertiary; row hover uses Subtle.
  - Acrylic chrome: header (on a backdrop child), inline pane and rail, each with a SurfaceStroke
    inner edge. Chrome drops its blur while any transient is open, so at most one
    `backdrop-filter` is on the page at any time.
  - Transients: menus, popovers, listboxes, toasts, overlay pane and search use Acrylic with
    SurfaceStrokeFlyout, 8 px radius and shadow16, plus an `@supports` fallback. Tooltips are
    solid Acrylic fallback (Fluent keeps hidden tooltips in the DOM). Dialogs are solid
    SolidBackground Base over 30 % Smoke.
  - Crossfade 400 ms. Light Acrylic luminosity 89 % (85 % fails Foreground3 over black). Dark
    `colorBrandForeground1` is `brand[120]`.
- **Verified**: see PR #270 body (yarn ci, vitest contrast/material tests, Playwright
  `materials.spec.ts`, failing e2e names compared with `main`, scroll sample, screenshots).
- **Open for PO**:
  - Tooltips are not Acrylic (reason above). The alternative is a per-tooltip visible class.
  - Brand text on a hovered list row is 4.37–4.49:1 (not gated).
  - Card and surface strokes are WinUI's decorative ~1.2:1 edges; only control strokes are gated at 3:1.
- **Live-verified**: not live-verified (cloud runner, no LAN container).
