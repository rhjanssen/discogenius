import { makeStaticStyles, shorthands, tokens } from "@fluentui/react-components";
import { acrylicBlurRadius, acrylicFilterVariable, chromeBaseOpacityVariable, materialTokens } from "@/theme/theme";

/**
 * The one material system (docs/design/materials-and-layering.md):
 * - base: UltraBlur, from artwork, over a neutral fill (`UltraBlurBackground`);
 * - layer: the content region beside the nav pane (`contentLayerStyles`);
 * - cards: translucent WinUI card fills (`cardSurfaceStyles`, `cardSecondarySurfaceStyles`);
 * - Acrylic: chrome (header blurred; nav pane and rail unblurred over the base) and
 *   light-dismiss transient surfaces. The blur and luminosity filters are the
 *   per-theme `--dg-material-acrylic-filter`.
 *   Dialogs are solid, as WinUI's ContentDialog, over Smoke.
 * Fill values live in `theme.ts` (`getMaterialPalette`) as `--dg-*` custom properties.
 */

/** Users who ask for less transparency, or forced colours, get solid fills and no bitmap or blur. */
export const reducedTransparencyMedia = "@media (prefers-reduced-transparency: reduce), (forced-colors: active)";
export const forcedColorsMedia = "@media (forced-colors: active)";
const noBackdropFilterSupport = "@supports not (backdrop-filter: blur(1px))";

export const acrylicTokens = {
  noiseOpacity: 0.02,
} as const;

const acrylicNoise = `url("data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns='http://www.w3.org/2000/svg' width='128' height='128'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='.9' numOctaves='2' stitchTiles='stitch'/><feColorMatrix values='1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 0 0 0 0 ${acrylicTokens.noiseOpacity}'/></filter><rect width='128' height='128' filter='url(#n)'/></svg>`,
)}")`;

const solid = (backgroundColor: string) => ({ backgroundColor, backgroundImage: "none", backdropFilter: "none" }) as const;
const acrylicFallback = solid(materialTokens.acrylicFallback);
const chromeFallback = solid(materialTokens.fillBase);

const acrylicLayers = (luminosity: string, fallback: ReturnType<typeof solid>, tint = "") => ({
  backgroundColor: luminosity,
  backgroundImage: `${acrylicNoise}${tint}`,
  [reducedTransparencyMedia]: fallback,
  [forcedColorsMedia]: {
    backgroundColor: "Canvas",
    ...shorthands.border("1px", "solid", "CanvasText"),
  },
});

/**
 * Acrylic without the backdrop filter, for chrome that never has content
 * beneath it (the inline pane and rail sit beside the content). Its backdrop
 * is the base, which is flat or already blurred, so a thinner luminosity fill
 * lets the artwork hue through and blurring adds nothing visible.
 */
export const acrylicFillStyles = acrylicLayers(materialTokens.acrylicPaneLuminosity, chromeFallback);

/** The blur of chrome with content scrolling beneath it, and the base laid over that (`ChromeBackdrop`). */
export const chromeBlurStyles = {
  backdropFilter: `blur(${acrylicBlurRadius})`,
  [reducedTransparencyMedia]: { backdropFilter: "none" },
} as const;
export const chromeBaseStyles = {
  opacity: `var(${chromeBaseOpacityVariable})`,
  [noBackdropFilterSupport]: { opacity: 1 },
} as const;

/** WinUI in-app Acrylic for what floats above the page: blur + luminosity filters, luminosity fill, tint, grain. Solid where it cannot or should not blur. */
const acrylicSurfaceStyles = {
  ...acrylicLayers(materialTokens.acrylicLuminosity, acrylicFallback, `, linear-gradient(${materialTokens.acrylicTint}, ${materialTokens.acrylicTint})`),
  backdropFilter: `var(${acrylicFilterVariable})`,
  [noBackdropFilterSupport]: acrylicFallback,
} as const;

/** Card (CardBackgroundFillColorDefault + CardStrokeColorDefault). Large cards: 8 px. */
export const cardSurfaceStyles = {
  backgroundColor: materialTokens.fillCard,
  ...shorthands.border(tokens.strokeWidthThin, "solid", materialTokens.strokeCard),
  ...shorthands.borderRadius(tokens.borderRadiusXLarge),
} as const;

/** Secondary card: list containers, tables and nested groups. */
export const cardSecondarySurfaceStyles = {
  ...cardSurfaceStyles,
  backgroundColor: materialTokens.fillCardSecondary,
} as const;

/** Content region on the base (LayerFillColorDefault). */
export const contentLayerStyles = {
  backgroundColor: materialTokens.fillLayer,
} as const;

/** A control on artwork: white on a dark veil, so it reads over any cover in either theme. */
export const onArtworkControlStyles = {
  color: tokens.colorNeutralForegroundStaticInverted,
  backgroundColor: "rgba(0, 0, 0, 0.5)",
  cursor: "pointer",
  "&:hover": { backgroundColor: "rgba(0, 0, 0, 0.7)" },
} as const;

/**
 * Acrylic chrome and transient surfaces carry this attribute so one rule can
 * keep a single backdrop blur on screen (see `useMaterialStaticStyles`).
 */
export const acrylicChromeAttribute = { "data-dg-acrylic": "chrome" } as const;
export const acrylicTransientAttribute = { "data-dg-acrylic": "transient" } as const;

const fluentTransients = ".fui-MenuPopover, .fui-PopoverSurface, .fui-Listbox, .fui-Toast, .fui-OverlayDrawer";
const transientSurfaces = `:is(${fluentTransients}, [data-dg-acrylic="transient"])`;
const chromeSurfaces = `[data-dg-acrylic="chrome"]`;
const menuItems = ":is(.fui-MenuItem, .fui-MenuItemCheckbox, .fui-MenuItemRadio)";

type StyleTree = { readonly [key: string]: unknown };

const declarations = (style: StyleTree) => Object.entries(style)
  .filter((entry): entry is [string, string] => typeof entry[1] === "string")
  .map(([property, value]) =>
    `${property.startsWith("--") ? property : property.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}:${value};`)
  .join("");

/** One rule with its nested `@media` / `@supports` blocks; Griffel's object form drops those for static styles. */
const staticRule = (selector: string, style: StyleTree) => `${selector}{${declarations(style)}}${Object.entries(style)
  .filter((entry): entry is [string, StyleTree] => typeof entry[1] === "object" && entry[1] !== null)
  .map(([condition, nested]) => `${condition}{${selector}{${declarations(nested)}}}`)
  .join("")}`;

/**
 * Fluent's transient surfaces render in portals, so their materials are
 * applied once by static class name. `:root` outranks Fluent's atomic classes.
 *
 * One blur per stack: while any transient surface is open, chrome shows only
 * the base and none of the content beneath it, and
 * a transient opened over another one
 * (a submenu, a listbox in a popover) is solid. So the page has at
 * most one `backdrop-filter` at any time.
 */
export const useMaterialStaticStyles = makeStaticStyles([
  staticRule(`:root ${transientSurfaces}`, {
    ...acrylicSurfaceStyles,
    borderColor: materialTokens.strokeFlyout,
  }),
  staticRule(`:root :is(.fui-MenuPopover, .fui-PopoverSurface, .fui-Listbox, .fui-Tooltip__content, .fui-Toast)`, {
    borderRadius: tokens.borderRadiusXLarge,
  }),
  // Fluent keeps every label/description tooltip in the DOM while hidden, so
  // `:has` cannot tell an open one, and most sit on Acrylic chrome: tooltips
  // take the Acrylic fallback fill instead of a second blur.
  staticRule(`:root .fui-Tooltip__content`, {
    backgroundColor: materialTokens.acrylicFallback,
    ...shorthands.border(tokens.strokeWidthThin, "solid", materialTokens.strokeFlyout),
    boxShadow: tokens.shadow8,
  }),
  staticRule(`:root .fui-OverlayDrawer`, { borderRight: `${tokens.strokeWidthThin} solid ${materialTokens.strokeSurface}` }),
  staticRule(`:root :is(.fui-MenuPopover, .fui-PopoverSurface, .fui-Listbox)`, { boxShadow: tokens.shadow16 }),
  // Items sit on the Acrylic, as WinUI MenuFlyoutItem: transparent at rest.
  staticRule(`:root .fui-MenuPopover ${menuItems}`, { backgroundColor: tokens.colorTransparentBackground }),
  staticRule(`:root .fui-MenuPopover ${menuItems}:hover`, { backgroundColor: materialTokens.fillSubtleHover }),
  staticRule(`:root .fui-MenuPopover ${menuItems}:active`, { backgroundColor: materialTokens.fillSubtlePressed }),
  staticRule(`:root:has(${transientSurfaces}) ${chromeSurfaces}`, { backdropFilter: "none" }),
  staticRule(`:root:has(${transientSurfaces}) ${chromeSurfaces} + *`, { opacity: "1" }),
  staticRule(`:root [data-portal-node]:has(${transientSurfaces}) ~ [data-portal-node] ${transientSurfaces}`, acrylicFallback),
  staticRule(`:root:has([data-dg-acrylic="transient"]) [data-portal-node] ${transientSurfaces}`, acrylicFallback),
  // ContentDialog: solid SolidBackground Base with a surface stroke, over Smoke.
  staticRule(`:root .fui-DialogSurface`, {
    backgroundColor: materialTokens.fillSolidBase,
    ...shorthands.border(tokens.strokeWidthThin, "solid", materialTokens.strokeSurface),
    [forcedColorsMedia]: { backgroundColor: "Canvas", borderColor: "CanvasText" },
  }),
  staticRule(`:root .fui-DialogSurface__backdrop`, { backgroundColor: materialTokens.fillSmoke }),
  // Controls take WinUI's ControlFill: they lie on the surface below them. Fluent
  // web fills them with the page colour, a black slab on a tinted base.
  staticRule(`:is(.fui-Button, .fui-Input, .fui-SearchBox, .fui-Textarea, .fui-Combobox, .fui-Dropdown, .fui-SpinButton)`, {
    "--colorNeutralBackground1": materialTokens.fillControl,
    "--colorNeutralBackground1Hover": materialTokens.fillControlHover,
    "--colorNeutralBackground1Pressed": materialTokens.fillControlPressed,
  }),
]);
