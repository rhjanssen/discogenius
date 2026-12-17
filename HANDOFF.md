# Session Handoff

- **Issue**: #262 (S5: neutral base, artwork-only UltraBlur with crossfade, one material system).
- **Branch**: `agent/issue-262` (PR #270). `main` was merged in as f44b400c.
- **Done (PO review round 2 on #270)**:
  - Acrylic keeps the artwork hue. CSS cannot do WinUI's luminosity blend from inside sticky
    chrome (a blend inside a stacking context only sees that context). Dark Acrylic uses
    backdrop filters `contrast(50%) brightness(35%) saturate(300%)` under a 38 % luminosity
    fill. The unblurred pane and rail take a 50 % fill (`--dg-material-acrylic-pane-luminosity`).
    Light keeps WinUI's plain recipe (89 %). While a transient holds the one blur, the header
    turns solid.
  - Content layer beside the pane or rail: CardStroke top and left, 8 px top-left corner (the
    cut-out takes the pane fill). The header and pane drop their inner strokes there. The compact
    header keeps its SurfaceStroke.
  - Artwork-page scroll cost found and fixed. The compositor rescaled the 480 × 270 UltraBlur
    bitmap on every header backdrop read. A second, empty background layer makes Chromium
    raster it once. Album p95 on 1 CPU: 33.4 ms (previous commit) → 16.7–16.8 ms (`main` 16.8).
    The header keeps its blur on artwork pages.
  - Screenshots retaken (`docs/design-reference/materials-s5/{before,after,after-reduced-transparency}`).
    Plan doc §6.1 updated.
  - Both axe e2e specs share `e2e/utils/axe.ts`, which waits for finite animations first. With
    plain fills, axe now resolves backgrounds and was reading text mid-fade.
- **Verified**: `yarn ci`, vitest contrast gate (filter model checked against Chromium pixels),
  Playwright `materials.spec.ts` 10 tests × 3 repeats, full e2e vs `main` by failing name
  (0 newly failing), scroll probe `main` vs branch at 4 and 1 CPUs. Numbers are in the PR body.
- **Open for PO**:
  - Light Acrylic is unchanged (89 % luminosity). Light UltraBlur washes are pale (≥ ~227),
    so there is little hue for it to carry.
  - The header goes solid while a menu or flyout is open, so on artwork pages it loses its
    hue for that time. The pane is unaffected.
  - Brand text on a hovered list row is 4.37–4.49:1 and is not gated (PO accepted, noted).
  - Tooltips stay solid (PO accepted).
- **Live-verified**: no. Cloud runner, no LAN container, stubbed APIs only.
