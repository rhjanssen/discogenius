import { makeStaticStyles, shorthands, tokens } from "@fluentui/react-components";

/**
 * The one material system (Fluent 2 / WinUI 3 layering):
 * - base: the neutral Mica-like canvas, or UltraBlur on artwork pages (`UltraBlurBackground`);
 * - content layer: solid cards and lists (`layerSurfaceStyles`);
 * - transient surfaces: Acrylic (`acrylicSurfaceStyles`) on menus, popovers,
 *   listboxes and the overlay nav pane. Dialogs stay solid, as WinUI's ContentDialog.
 */

/** Users who ask for less transparency, or forced colours, get solid tokens and no bitmap or blur. */
export const reducedTransparencyMedia = "@media (prefers-reduced-transparency: reduce), (forced-colors: active)";
export const forcedColorsMedia = "@media (forced-colors: active)";

/** Base layer behind the shell on neutral pages (and under UltraBlur while it fades). */
export const baseLayerColor = tokens.colorNeutralBackground3;

/**
 * WinUI Acrylic recipe. The luminosity and tint fills are theme tokens
 * (`colorAcrylicLuminosity`, `colorAcrylicTint`) built from `acrylicOpacity`;
 * `ultraBlurContrast.test.ts` gates text contrast over a worst-case backdrop.
 */
export const acrylicTokens = {
  blurRadius: "30px",
  saturation: "125%",
  noiseOpacity: 0.02,
} as const;

/** WinUI AcrylicInAppFillColorDefault, with luminosity raised until secondary text passes 4.5:1. */
export const acrylicOpacity = {
  light: { luminosity: 0.96, tint: 0 },
  dark: { luminosity: 0.92, tint: 0.15 },
} as const;

const acrylicNoise = `url("data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns='http://www.w3.org/2000/svg' width='128' height='128'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='.9' numOctaves='2' stitchTiles='stitch'/><feColorMatrix values='1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 0 0 0 0 ${acrylicTokens.noiseOpacity}'/></filter><rect width='128' height='128' filter='url(#n)'/></svg>`,
)}")`;

export const acrylicSurfaceStyles = {
  backgroundColor: "var(--colorAcrylicLuminosity)",
  backgroundImage: `${acrylicNoise}, linear-gradient(var(--colorAcrylicTint), var(--colorAcrylicTint))`,
  backdropFilter: `blur(${acrylicTokens.blurRadius}) saturate(${acrylicTokens.saturation})`,
  [reducedTransparencyMedia]: {
    backgroundColor: tokens.colorNeutralBackground1,
    backgroundImage: "none",
    backdropFilter: "none",
  },
  [forcedColorsMedia]: {
    backgroundColor: "Canvas",
    ...shorthands.border("1px", "solid", "CanvasText"),
  },
} as const;

/** Content layer: solid fill, 1 px card stroke, no shadow. */
export const layerSurfaceStyles = {
  backgroundColor: tokens.colorNeutralBackground1,
  ...shorthands.border(tokens.strokeWidthThin, "solid", tokens.colorNeutralStroke2),
  ...shorthands.borderRadius(tokens.borderRadiusXLarge),
} as const;

const transientSurfaces = ":is(.fui-MenuPopover, .fui-PopoverSurface, .fui-Listbox)";

type StyleTree = { readonly [key: string]: unknown };

const declarations = (style: StyleTree) => Object.entries(style)
  .filter((entry): entry is [string, string] => typeof entry[1] === "string")
  .map(([property, value]) => `${property.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}:${value};`)
  .join("");

/** One rule with its nested `@media` blocks; Griffel's object form drops those for static styles. */
const staticRule = (selector: string, style: StyleTree) => `${selector}{${declarations(style)}${Object.entries(style)
  .filter((entry): entry is [string, StyleTree] => typeof entry[1] === "object" && entry[1] !== null)
  .map(([media, nested]) => `${media}{${declarations(nested)}}`)
  .join("")}}`;

/**
 * Fluent's transient surfaces render in portals, so Acrylic is applied once by
 * their static class names. `:root` outranks Fluent's single-class atomic fill.
 * A transient surface opened over another one (a submenu, a listbox in a
 * popover) goes solid so no screen point stacks two backdrop blurs.
 */
export const useMaterialStaticStyles = makeStaticStyles([
  staticRule(`:root ${transientSurfaces}`, acrylicSurfaceStyles),
  // Items sit on the Acrylic, as WinUI MenuFlyoutItem: transparent at rest.
  staticRule(`:root .fui-MenuPopover :is(.fui-MenuItem, .fui-MenuItemCheckbox, .fui-MenuItemRadio)`, {
    backgroundColor: tokens.colorSubtleBackground,
  }),
  staticRule(`:root .fui-MenuPopover :is(.fui-MenuItem, .fui-MenuItemCheckbox, .fui-MenuItemRadio):hover`, {
    backgroundColor: tokens.colorSubtleBackgroundHover,
  }),
  staticRule(`:root .fui-MenuPopover :is(.fui-MenuItem, .fui-MenuItemCheckbox, .fui-MenuItemRadio):active`, {
    backgroundColor: tokens.colorSubtleBackgroundPressed,
  }),
  staticRule(`:root [data-portal-node]:has(${transientSurfaces}) ~ [data-portal-node] ${transientSurfaces}`, {
    backgroundColor: tokens.colorNeutralBackground1,
    backgroundImage: "none",
    backdropFilter: "none",
  }),
]);
