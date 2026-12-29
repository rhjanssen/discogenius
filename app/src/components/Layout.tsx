import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { NavLink, Outlet, useLocation } from "react-router-dom";
import {
  Button,
  Hamburger,
  Tooltip,
  makeStyles,
  tokens,
  mergeClasses,
  useRestoreFocusTarget,
} from "@fluentui/react-components";
import { ArrowLeft20Regular, Search20Regular } from "@fluentui/react-icons";
const logo = "/assets/images/logo.png";
import { useQueueStatus } from "@/hooks/useQueueStatus";
import { useNavBadges } from "@/hooks/useNavBadges";
import { breakpointMedia, useBreakpoint } from "@/hooks/useBreakpoint";
import { useHeightVariable } from "@/hooks/useHeightVariable";
import GlobalSearch from "./GlobalSearch";
import ScrollRestoration from "./ScrollRestoration";
import { AppNavDrawer, AppNavRail } from "./AppNavDrawer";
import { routeLabel } from "./navRoutes";
import { UltraBlurBackground } from "@/ultrablur/UltraBlurBackground";
import { ChromeBackdrop } from "@/ultrablur/ChromeBackdrop";
import type { UltraBlurColors } from "@/ultrablur/colors";
import { useUltraBlurContext } from "@/providers/UltraBlurContext";
import { hexToRgb } from "@/ultrablur/color";
import { ProviderAuthNotice } from "@/components/ProviderAuthNotice";
import { OfflineNotice } from "@/components/OfflineNotice";
import { PlayerBarContext } from "@/providers/PlayerContext";
import { useTheme } from "@/providers/themeContext";
import { getMaterialPalette, materialTokens } from "@/theme/theme";
import { acrylicFillStyles, contentLayerStyles, forcedColorsMedia, useMaterialStaticStyles } from "@/theme/materials";
import {
  appBarHeightCssVariable,
  pageMarginCssVariable,
  playerHeightCssVariable,
  pageInsetTop,
  pageInsetTopDesktop,
  visuallyHiddenStyle,
} from "@/components/ui/sharedLayoutStyles";

function isStandaloneDisplayMode(): boolean {
  const nav = navigator as Navigator & { standalone?: boolean };
  return Boolean(nav.standalone) || Boolean(window.matchMedia?.("(display-mode: standalone)").matches);
}

function setThemeColor(content: string) {
  const meta = document.querySelector('meta[name="theme-color"]') as HTMLMetaElement | null;
  if (!meta) return;
  meta.setAttribute("content", content);
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function clamp255(v: number): number {
  return Math.max(0, Math.min(255, Math.round(v)));
}

function rgbToHex(rgb: { r: number; g: number; b: number }): string {
  const to2 = (n: number) => clamp255(n).toString(16).padStart(2, "0");
  return `#${to2(rgb.r)}${to2(rgb.g)}${to2(rgb.b)}`.toUpperCase();
}

function mixHex(a: string, b: string, t: number): string {
  const aa = hexToRgb(a);
  const bb = hexToRgb(b);
  const tt = clamp01(t);
  return rgbToHex({
    r: aa.r + (bb.r - aa.r) * tt,
    g: aa.g + (bb.g - aa.g) * tt,
    b: aa.b + (bb.b - aa.b) * tt,
  });
}

function deriveStatusBarColor(colors: UltraBlurColors | null, isDark: boolean): string {
  const baseSurface = getMaterialPalette(isDark ? "dark" : "light").fillBase.color;
  if (!colors) return baseSurface;
  return mixHex(mixHex(colors.topLeft, colors.topRight, 0.5), baseSurface, 0.65);
}

const useStyles = makeStyles({
  // Title bar: Acrylic chrome over the content scrolling beneath it. The
  // material sits on a backdrop child, not the header, so the search flyout
  // inside the header is not nested in a backdrop root and blurs the page.
  header: {
    position: "sticky",
    top: 0,
    zIndex: 50,
    paddingTop: "env(safe-area-inset-top)",
    paddingLeft: "env(safe-area-inset-left)",
    paddingRight: "env(safe-area-inset-right)",
    display: "block",
  },
  headerBackdrop: {
    borderBottom: `${tokens.strokeWidthThin} solid ${materialTokens.strokeSurface}`,
    [forcedColorsMedia]: {
      backgroundColor: "Canvas",
      borderBottom: "1px solid CanvasText",
    },
  },
  // Beside the pane, the header and pane are one chrome surface and the
  // content layer's own stroke draws the edge (WinUI NavigationView).
  headerBackdropBesidePane: {
    borderBottomStyle: "none",
  },
  headerInner: {
    padding: `${tokens.spacingVerticalS} ${tokens.spacingHorizontalS}`,
    display: "flex",
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.spacingHorizontalS,
    boxSizing: "border-box",
    width: "100%",
    [breakpointMedia.medium]: {
      gap: tokens.spacingHorizontalM,
      padding: `${tokens.spacingVerticalXS} ${tokens.spacingHorizontalM}`,
    },
  },
  headerRow: {
    display: "flex",
    alignItems: "center",
    gap: tokens.spacingHorizontalXS,
    flex: "0 0 auto",
    minWidth: 0,
  },
  logoSection: {
    display: "flex",
    alignItems: "center",
    gap: tokens.spacingHorizontalXS,
    minWidth: 0,
    [breakpointMedia.medium]: {
      gap: tokens.spacingHorizontalS,
    },
  },
  logoLink: {
    backgroundColor: tokens.colorTransparentBackground,
    border: "none",
    padding: tokens.spacingVerticalNone,
    cursor: "pointer",
    minHeight: "36px",
    minWidth: "34px",
    color: tokens.colorNeutralForeground1,
    maxWidth: "100%",
    textDecorationLine: "none",
    [breakpointMedia.medium]: {
      padding: tokens.spacingVerticalNone,
      minHeight: "40px",
    },
  },
  logo: {
    display: "block",
    height: "30px",
    width: "30px",
    objectFit: "contain",
    flexShrink: 0,
    [breakpointMedia.medium]: {
      height: "36px",
      width: "36px",
    },
  },
  logoTitle: {
    display: "none",
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
    fontSize: tokens.fontSizeBase300,
    lineHeight: tokens.lineHeightBase300,
    fontWeight: tokens.fontWeightSemibold,
    [breakpointMedia.medium]: {
      display: "block",
      fontSize: tokens.fontSizeBase500,
      lineHeight: tokens.lineHeightBase500,
    },
  },
  compactActions: {
    marginLeft: "auto",
    display: "flex",
    alignItems: "center",
  },
  searchSection: {
    display: "flex",
    flex: "1 1 auto",
    minWidth: 0,
    justifyContent: "center",
  },
  searchContainer: {
    width: "100%",
    maxWidth: "560px",
    minWidth: 0,
    [breakpointMedia.compactOnly]: {
      maxWidth: "none",
    },
  },
  bodyShell: {
    display: "flex",
    alignItems: "stretch",
    minHeight: `calc(100vh - var(${appBarHeightCssVariable}, 56px) - var(${playerHeightCssVariable}, 0px))`,
    width: "100%",
    minWidth: 0,
  },
  contentLayer: {
    ...contentLayerStyles,
    position: "relative",
    // A page may draw a photo behind its own content (DetailPhoto).
    isolation: "isolate",
    flex: "1 1 auto",
    minWidth: 0,
    display: "flex",
    flexDirection: "column",
  },
  // WinUI NavigationView content: CardStroke on the edges that meet the
  // chrome and an 8 px top-left corner. The corner's cut-out shows the base,
  // so it takes the pane's fill there, masked to the outside of the arc.
  contentLayerBesidePane: {
    borderTop: `${tokens.strokeWidthThin} solid ${materialTokens.strokeCard}`,
    borderLeft: `${tokens.strokeWidthThin} solid ${materialTokens.strokeCard}`,
    borderTopLeftRadius: tokens.borderRadiusXLarge,
    "::before": {
      ...acrylicFillStyles,
      content: '""',
      position: "absolute",
      top: `calc(-1 * ${tokens.strokeWidthThin})`,
      left: `calc(-1 * ${tokens.strokeWidthThin})`,
      width: tokens.borderRadiusXLarge,
      height: tokens.borderRadiusXLarge,
      pointerEvents: "none",
      maskImage: `radial-gradient(circle at 100% 100%, transparent calc(${tokens.borderRadiusXLarge} - 0.5px), #000 ${tokens.borderRadiusXLarge})`,
      [forcedColorsMedia]: { display: "none" },
    },
  },
  // The same edge and corner where the content meets the player bar. Content
  // scrolls beneath, so the cut-out shows the whole chrome and not only its fill.
  playerEdge: {
    position: "sticky",
    bottom: `var(${playerHeightCssVariable}, 0px)`,
    // Above sticky DataGrid headers (10) and overlays, below PlayerBar (40).
    zIndex: 35,
    height: tokens.borderRadiusXLarge,
    marginTop: `calc(-1 * ${tokens.borderRadiusXLarge})`,
    marginLeft: `calc(-1 * ${tokens.strokeWidthThin})`,
    boxSizing: "border-box",
    borderBottom: `${tokens.strokeWidthThin} solid ${materialTokens.strokeCard}`,
    borderLeft: `${tokens.strokeWidthThin} solid ${materialTokens.strokeCard}`,
    borderBottomLeftRadius: tokens.borderRadiusXLarge,
    pointerEvents: "none",
  },
  playerCorner: {
    position: "absolute",
    left: `calc(-1 * ${tokens.strokeWidthThin})`,
    bottom: `calc(-1 * ${tokens.strokeWidthThin})`,
    width: tokens.borderRadiusXLarge,
    height: tokens.borderRadiusXLarge,
    isolation: "isolate",
    maskImage: `radial-gradient(circle at 100% 0, transparent calc(${tokens.borderRadiusXLarge} - 0.5px), #000 ${tokens.borderRadiusXLarge})`,
    [forcedColorsMedia]: { display: "none" },
  },
  main: {
    flex: "1 1 auto",
    minWidth: 0,
    // Pages lay out by this width, not the window's: the navigation pane takes a part of it.
    containerType: "inline-size",
    marginTop: tokens.spacingVerticalNone,
    marginBottom: tokens.spacingVerticalNone,
    marginLeft: "auto",
    marginRight: "auto",
    // NavigationView page margins: 8 px compact, 24 px medium, 32 px expanded.
    [pageMarginCssVariable]: `max(${tokens.spacingHorizontalS}, env(safe-area-inset-left), env(safe-area-inset-right))`,
    paddingLeft: `var(${pageMarginCssVariable})`,
    paddingRight: `var(${pageMarginCssVariable})`,
    paddingBottom: `max(${tokens.spacingVerticalM}, env(safe-area-inset-bottom))`,
    paddingTop: pageInsetTop,
    boxSizing: "border-box",
    width: "100%",
    overflowX: "clip",
    [breakpointMedia.medium]: {
      [pageMarginCssVariable]: `max(${tokens.spacingHorizontalXXL}, env(safe-area-inset-left), env(safe-area-inset-right))`,
      paddingTop: pageInsetTopDesktop,
    },
    [breakpointMedia.expanded]: {
      [pageMarginCssVariable]: tokens.spacingHorizontalXXXL,
    },
  },
  authMain: {
    height: "100dvh",
    paddingTop: "env(safe-area-inset-top)",
    paddingRight: "env(safe-area-inset-right)",
    paddingBottom: "env(safe-area-inset-bottom)",
    paddingLeft: "env(safe-area-inset-left)",
    display: "flex",
    flexDirection: "column",
    [breakpointMedia.medium]: {
      paddingTop: "env(safe-area-inset-top)",
      paddingRight: "env(safe-area-inset-right)",
      paddingBottom: "env(safe-area-inset-bottom)",
      paddingLeft: "env(safe-area-inset-left)",
    },
  },
  wrapper: {
    minHeight: "100vh",
    position: "relative",
    zIndex: 1,
  },
  authWrapper: {
    position: "fixed",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    height: "100dvh",
    minHeight: "100dvh",
    overflow: "hidden",
  },
  skipLink: {
    position: "fixed",
    top: tokens.spacingVerticalS,
    left: tokens.spacingHorizontalS,
    zIndex: 1000,
    padding: `${tokens.spacingVerticalS} ${tokens.spacingHorizontalM}`,
    borderRadius: tokens.borderRadiusMedium,
    color: tokens.colorNeutralForegroundOnBrand,
    backgroundColor: tokens.colorBrandBackground,
    transform: "translateY(-160%)",
    transitionProperty: "transform",
    transitionDuration: tokens.durationFast,
    "&:focus": {
      transform: "translateY(0)",
    },
    "@media (prefers-reduced-motion: reduce)": {
      transitionDuration: "0.01ms",
    },
  },
  visuallyHidden: visuallyHiddenStyle,
});

const Layout = () => {
  useMaterialStaticStyles();
  const styles = useStyles();
  const location = useLocation();
  const appBarRef = useHeightVariable(appBarHeightCssVariable);
  const playerBar = useContext(PlayerBarContext);
  const mainRef = useRef<HTMLElement | null>(null);
  const previousPathRef = useRef<string | null>(null);
  const [routeAnnouncement, setRouteAnnouncement] = useState("");
  const breakpoint = useBreakpoint();
  // Expanded width: the inline pane collapses to the rail. Narrower: the
  // pane opens as an overlay over the rail (medium) or the content (compact).
  const [paneExpanded, setPaneExpanded] = useState(true);
  const [overlayOpen, setOverlayOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const restoreFocusTargetAttributes = useRestoreFocusTarget();
  const { colors } = useUltraBlurContext();
  const { isDarkMode } = useTheme();
  const { stats } = useQueueStatus();
  const { unmappedFiles, health } = useNavBadges();
  const isAuthRoute = location.pathname === "/auth";
  const badges = useMemo(
    () => ({ queue: stats.downloading + stats.pending, unmapped: unmappedFiles, health }),
    [stats.downloading, stats.pending, unmappedFiles, health],
  );
  const inlinePane = breakpoint === "expanded" && paneExpanded;
  const showRail = breakpoint !== "compact" && !inlinePane;
  const paneBeside = inlinePane || showRail;
  const compactSearch = breakpoint === "compact";
  const navExpanded = inlinePane || overlayOpen;

  useEffect(() => {
    setOverlayOpen(false);
    if (breakpoint !== "compact") setSearchOpen(false);
  }, [breakpoint]);

  useEffect(() => {
    setSearchOpen(false);
  }, [location.key]);

  const toggleNavigation = () => {
    if (breakpoint === "expanded") {
      setPaneExpanded((prev) => !prev);
    } else {
      setOverlayOpen((prev) => !prev);
    }
  };

  useEffect(() => {
    if (!isStandaloneDisplayMode()) return;
    try {
      setThemeColor(deriveStatusBarColor(colors, isDarkMode));
    } catch (e) {
      console.warn("Failed to update theme-color:", e);
    }
  }, [colors, isDarkMode]);

  useEffect(() => {
    const label = routeLabel(location.pathname);
    document.title = label === "Library" ? "Discogenius" : `${label} | Discogenius`;
    setRouteAnnouncement(`${label} page`);

    const isInitialRoute = previousPathRef.current === null;
    previousPathRef.current = location.pathname;
    if (isInitialRoute) return;

    const main = mainRef.current;
    if (!main) return;

    const focusedOnLeaving = document.activeElement;
    /** Done once the heading has focus, or the user has put it somewhere else, such as the open pane. */
    const focusHeading = () => {
      const active = document.activeElement;
      if (active !== focusedOnLeaving && active !== document.body) return true;
      const heading = main.querySelector<HTMLElement>("h1");
      if (!heading) return false;
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
      // While the new page loads, the old one is still there but hidden, and cannot take focus.
      return document.activeElement === heading;
    };
    if (focusHeading()) return;

    const observer = new MutationObserver(() => {
      if (focusHeading()) observer.disconnect();
    });
    observer.observe(main, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [location.pathname]);

  return (
    <>
      <ScrollRestoration />
      <UltraBlurBackground />
      {!isAuthRoute ? (
        <a className={styles.skipLink} href="#main-content">
          Skip to main content
        </a>
      ) : null}
      <div className={mergeClasses(styles.wrapper, isAuthRoute && styles.authWrapper)}>
        {!isAuthRoute ? (
          <header ref={appBarRef} className={styles.header}>
            <ChromeBackdrop className={mergeClasses(styles.headerBackdrop, paneBeside && styles.headerBackdropBesidePane)} />
            <div className={styles.headerInner}>
              {compactSearch && searchOpen ? (
                <>
                  <Tooltip content="Close search" relationship="label">
                    <Button appearance="subtle" icon={<ArrowLeft20Regular />} onClick={() => setSearchOpen(false)} />
                  </Tooltip>
                  <div className={styles.searchSection}>
                    <div className={styles.searchContainer}>
                      <GlobalSearch />
                    </div>
                  </div>
                </>
              ) : (
                <>
                  <div className={styles.headerRow}>
                    <Tooltip content="Toggle navigation" relationship="label">
                      <Hamburger
                        onClick={toggleNavigation}
                        aria-expanded={navExpanded}
                        {...restoreFocusTargetAttributes}
                      />
                    </Tooltip>
                    <NavLink
                      to="/"
                      end
                      className={mergeClasses(styles.logoSection, styles.logoLink)}
                      aria-label="Discogenius library"
                    >
                      <img src={logo} alt="" className={styles.logo} />
                      <span className={styles.logoTitle}>Discogenius</span>
                    </NavLink>
                  </div>

                  {compactSearch ? (
                    <div className={styles.compactActions}>
                      <ProviderAuthNotice />
                      <Tooltip content="Search" relationship="label">
                        <Button appearance="subtle" icon={<Search20Regular />} onClick={() => setSearchOpen(true)} />
                      </Tooltip>
                    </div>
                  ) : (
                    <div className={styles.searchSection}>
                      <div className={styles.searchContainer}>
                        <GlobalSearch />
                      </div>
                    </div>
                  )}
                  {compactSearch ? null : <ProviderAuthNotice />}
                </>
              )}
            </div>
          </header>
        ) : null}

        {isAuthRoute ? (
          <main
            id="main-content"
            ref={mainRef}
            tabIndex={-1}
            className={mergeClasses(styles.main, styles.authMain)}
          >
            <OfflineNotice />
            <Outlet />
          </main>
        ) : (
          <div className={styles.bodyShell}>
            {inlinePane ? (
              <AppNavDrawer type="inline" open badges={badges} onOpenChange={setPaneExpanded} />
            ) : (
              <AppNavDrawer type="overlay" open={overlayOpen} badges={badges} onOpenChange={setOverlayOpen} />
            )}
            {showRail ? <AppNavRail badges={badges} /> : null}
            <div className={mergeClasses(styles.contentLayer, paneBeside && styles.contentLayerBesidePane)}>
              <main id="main-content" ref={mainRef} tabIndex={-1} className={styles.main}>
                <OfflineNotice />
                <Outlet />
              </main>
              {playerBar && paneBeside ? (
                <div className={styles.playerEdge} aria-hidden="true">
                  <div className={styles.playerCorner}><ChromeBackdrop /></div>
                </div>
              ) : null}
            </div>
          </div>
        )}
        {isAuthRoute ? null : playerBar}

        <div className={styles.visuallyHidden} role="status" aria-live="polite" aria-atomic="true">
          {routeAnnouncement}
        </div>
      </div>
    </>
  );
};

export default Layout;
