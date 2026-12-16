import { useEffect, useMemo, useRef, useState } from "react";
import { NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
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
import GlobalSearch from "./GlobalSearch";
import ScrollRestoration from "./ScrollRestoration";
import { AppNavDrawer, AppNavRail } from "./AppNavDrawer";
import { routeLabel } from "./navRoutes";
import { UltraBlurBackground } from "@/ultrablur/UltraBlurBackground";
import { renderUltraBlurDataUrl } from "@/ultrablur/renderUltraBlurBitmap";
import { ultraBlurFallbackMedia } from "@/ultrablur/colors";
import { useUltraBlurContext } from "@/providers/UltraBlurContext";
import { hexToRgb } from "@/ultrablur/color";
import { ProviderAuthNotice } from "@/components/ProviderAuthNotice";
import { useTheme } from "@/providers/themeContext";
import { darkTheme, lightTheme } from "@/theme/theme";
import {
  appBarHeightCssVariable,
  pageInsetTop,
  pageInsetTopDesktop,
} from "@/components/ui/sharedLayoutStyles";

const ultraBlurImageVariable = "--dg-ultrablur-image";

/** React Router's BrowserRouter keeps the history index in `history.state.idx`. */
function hasInAppHistory(): boolean {
  const state = window.history.state as { idx?: number } | null;
  return typeof state?.idx === "number" && state.idx > 0;
}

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

function deriveStatusBarColor(
  colors: { topLeft: string; topRight: string },
  isDark: boolean,
): string {
  const top = mixHex(colors.topLeft, colors.topRight, 0.5);
  const baseSurface = isDark
    ? darkTheme.colorNeutralBackground3
    : lightTheme.colorNeutralBackground1;
  return mixHex(top, baseSurface, 0.65);
}

const useStyles = makeStyles({
  // Content scrolls under the sticky header, so it cannot be see-through.
  // Instead it repaints the same UltraBlur bitmap, fixed to the viewport, so
  // it reads as transparent (WinUI Mica Alt) with a top scrim for contrast.
  header: {
    position: "sticky",
    top: 0,
    zIndex: 50,
    paddingTop: "env(safe-area-inset-top)",
    paddingLeft: "env(safe-area-inset-left)",
    paddingRight: "env(safe-area-inset-right)",
    display: "block",
    backgroundColor: tokens.colorNeutralBackground2,
    backgroundImage: `linear-gradient(to bottom, color-mix(in srgb, ${tokens.colorNeutralBackground1} 40%, transparent), transparent), var(${ultraBlurImageVariable}, none)`,
    backgroundAttachment: "scroll, fixed",
    backgroundSize: "100% 100%, cover",
    backgroundPosition: "center",
    [ultraBlurFallbackMedia]: {
      backgroundImage: "none",
    },
    "@media (forced-colors: active)": {
      borderBottom: "1px solid CanvasText",
    },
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
  compactSearchTrigger: {
    marginLeft: "auto",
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
    minHeight: `calc(100vh - var(${appBarHeightCssVariable}, 56px))`,
    width: "100%",
    minWidth: 0,
  },
  main: {
    flex: "1 1 auto",
    minWidth: 0,
    maxWidth: "1320px",
    marginTop: tokens.spacingVerticalNone,
    marginBottom: tokens.spacingVerticalNone,
    marginLeft: "auto",
    marginRight: "auto",
    // NavigationView page margins: 16 px compact, 24 px medium, 32 px expanded.
    paddingLeft: `max(${tokens.spacingHorizontalL}, env(safe-area-inset-left))`,
    paddingRight: `max(${tokens.spacingHorizontalL}, env(safe-area-inset-right))`,
    paddingBottom: `max(${tokens.spacingVerticalM}, env(safe-area-inset-bottom))`,
    paddingTop: pageInsetTop,
    boxSizing: "border-box",
    width: "100%",
    overflowX: "clip",
    [breakpointMedia.medium]: {
      paddingLeft: `max(${tokens.spacingHorizontalXXL}, env(safe-area-inset-left))`,
      paddingRight: `max(${tokens.spacingHorizontalXXL}, env(safe-area-inset-right))`,
      paddingTop: pageInsetTopDesktop,
    },
    [breakpointMedia.expanded]: {
      paddingLeft: tokens.spacingHorizontalXXXL,
      paddingRight: tokens.spacingHorizontalXXXL,
    },
  },
  authMain: {
    maxWidth: "none",
    minHeight: "100dvh",
    paddingTop: "env(safe-area-inset-top)",
    paddingRight: "env(safe-area-inset-right)",
    paddingBottom: "env(safe-area-inset-bottom)",
    paddingLeft: "env(safe-area-inset-left)",
    display: "flex",
    alignItems: "stretch",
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
  visuallyHidden: {
    position: "absolute",
    width: "1px",
    height: "1px",
    padding: 0,
    margin: "-1px",
    overflow: "hidden",
    clip: "rect(0, 0, 0, 0)",
    whiteSpace: "nowrap",
    border: 0,
  },
});

const Layout = () => {
  const styles = useStyles();
  const location = useLocation();
  const appBarRef = useRef<HTMLElement | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  const previousPathRef = useRef<string | null>(null);
  const [routeAnnouncement, setRouteAnnouncement] = useState("");
  const navigate = useNavigate();
  const breakpoint = useBreakpoint();
  // Expanded width: the inline pane collapses to the rail. Narrower: the
  // pane opens as an overlay over the rail (medium) or the content (compact).
  const [paneExpanded, setPaneExpanded] = useState(true);
  const [overlayOpen, setOverlayOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [canGoBack, setCanGoBack] = useState(false);
  const restoreFocusTargetAttributes = useRestoreFocusTarget();
  const { colors, isDarkMode: ultraBlurIsDarkMode } = useUltraBlurContext();
  const { isDarkMode } = useTheme();
  const { stats } = useQueueStatus();
  const { unmappedFiles, health } = useNavBadges();
  const isAuthRoute = location.pathname === "/auth";
  const badges = useMemo(
    () => ({ queue: stats.downloading + stats.pending, unmapped: unmappedFiles, health }),
    [stats.downloading, stats.pending, unmappedFiles, health],
  );
  const ultraBlurUrl = useMemo(
    () => renderUltraBlurDataUrl(colors, ultraBlurIsDarkMode),
    [colors, ultraBlurIsDarkMode],
  );
  const inlinePane = breakpoint === "expanded" && paneExpanded;
  const showRail = breakpoint !== "compact" && !inlinePane;
  const compactSearch = breakpoint === "compact";
  const navExpanded = inlinePane || overlayOpen;

  useEffect(() => {
    const root = document.documentElement;
    if (ultraBlurUrl) root.style.setProperty(ultraBlurImageVariable, `url("${ultraBlurUrl}")`);
    else root.style.removeProperty(ultraBlurImageVariable);
  }, [ultraBlurUrl]);

  useEffect(() => {
    setOverlayOpen(false);
    if (breakpoint !== "compact") setSearchOpen(false);
  }, [breakpoint]);

  useEffect(() => {
    setCanGoBack(hasInAppHistory());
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
      setThemeColor(
        deriveStatusBarColor({ topLeft: colors.topLeft, topRight: colors.topRight }, isDarkMode),
      );
    } catch (e) {
      console.warn("Failed to update theme-color:", e);
    }
  }, [colors.topLeft, colors.topRight, isDarkMode]);

  useEffect(() => {
    const el = appBarRef.current;
    if (!el) {
      document.documentElement.style.removeProperty(appBarHeightCssVariable);
      return;
    }
    const sync = () => {
      document.documentElement.style.setProperty(appBarHeightCssVariable, `${el.offsetHeight}px`);
    };
    sync();
    if (typeof ResizeObserver === "undefined") {
      return () => {
        document.documentElement.style.removeProperty(appBarHeightCssVariable);
      };
    }
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => {
      observer.disconnect();
      document.documentElement.style.removeProperty(appBarHeightCssVariable);
    };
  }, [isAuthRoute]);

  useEffect(() => {
    const label = routeLabel(location.pathname);
    document.title = label === "Library" ? "Discogenius" : `${label} | Discogenius`;
    setRouteAnnouncement(`${label} page`);

    const isInitialRoute = previousPathRef.current === null;
    previousPathRef.current = location.pathname;
    if (isInitialRoute) return;

    const main = mainRef.current;
    if (!main) return;

    let focused = false;
    const focusPage = () => {
      const heading = main.querySelector<HTMLElement>("h1");
      if (!heading) return false;
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
      focused = true;
      return true;
    };

    const observer = new MutationObserver(() => {
      if (focusPage()) observer.disconnect();
    });
    observer.observe(main, { childList: true, subtree: true });
    const headingTimer = window.setTimeout(focusPage, 100);
    const fallbackTimer = window.setTimeout(() => {
      if (!focused) main.focus({ preventScroll: true });
    }, 1200);
    const observerTimer = window.setTimeout(() => observer.disconnect(), 10_000);

    return () => {
      observer.disconnect();
      window.clearTimeout(headingTimer);
      window.clearTimeout(fallbackTimer);
      window.clearTimeout(observerTimer);
    };
  }, [location.pathname]);

  return (
    <>
      <ScrollRestoration />
      <UltraBlurBackground colors={colors} isDarkMode={ultraBlurIsDarkMode} />
      {!isAuthRoute ? (
        <a className={styles.skipLink} href="#main-content">
          Skip to main content
        </a>
      ) : null}
      <div className={mergeClasses(styles.wrapper, isAuthRoute && styles.authWrapper)}>
        {!isAuthRoute ? (
          <header ref={appBarRef} className={styles.header}>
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
                    {canGoBack ? (
                      <Tooltip content="Back" relationship="label">
                        <Button appearance="subtle" icon={<ArrowLeft20Regular />} onClick={() => navigate(-1)} />
                      </Tooltip>
                    ) : null}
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
                    <div className={styles.compactSearchTrigger}>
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
            <ProviderAuthNotice />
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
            <main id="main-content" ref={mainRef} tabIndex={-1} className={styles.main}>
              <ProviderAuthNotice />
              <Outlet />
            </main>
          </div>
        )}

        <div className={styles.visuallyHidden} role="status" aria-live="polite" aria-atomic="true">
          {routeAnnouncement}
        </div>
      </div>
    </>
  );
};

export default Layout;
