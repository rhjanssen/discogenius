import { useEffect, useMemo, useState, type MouseEvent, type ReactElement, type SyntheticEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  Badge,
  CounterBadge,
  Hamburger,
  Nav,
  NavCategory,
  NavCategoryItem,
  NavDivider,
  NavDrawer,
  NavDrawerBody,
  NavDrawerHeader,
  NavItem,
  NavSubItem,
  NavSubItemGroup,
  Tooltip,
  makeStyles,
  mergeClasses,
  tokens,
  type NavItemValue,
  type OnNavItemSelectData,
} from "@fluentui/react-components";
import {
  HeartPulse20Filled,
  HeartPulse20Regular,
  Library20Filled,
  Library20Regular,
  Pulse20Filled,
  Pulse20Regular,
  Settings20Filled,
  Settings20Regular,
  bundleIcon,
} from "@fluentui/react-icons";
import type { HealthOverallStatusContract } from "@contracts/system-status";
import { acrylicChromeAttribute, acrylicSurfaceStyles, forcedColorsMedia } from "@/theme/materials";
import { materialTokens } from "@/theme/theme";
import { navTree, resolveActiveNav, type NavBadgeKey, type NavEntry, type NavLeaf } from "./navRoutes";

const LibraryIcon = bundleIcon(Library20Filled, Library20Regular);
const ActivityIcon = bundleIcon(Pulse20Filled, Pulse20Regular);
const SettingsIcon = bundleIcon(Settings20Filled, Settings20Regular);
const SystemIcon = bundleIcon(HeartPulse20Filled, HeartPulse20Regular);
const bundledIcons: Record<string, ReactElement> = {
  library: <LibraryIcon />,
  activity: <ActivityIcon />,
  "/settings": <SettingsIcon />,
  system: <SystemIcon />,
};

export interface NavBadgeCounts {
  queue: number;
  unmapped: number;
  health: HealthOverallStatusContract;
}

const healthLabel: Record<HealthOverallStatusContract, string> = {
  healthy: "healthy",
  degraded: "needs attention",
  unhealthy: "unhealthy",
};

// The inline pane and rail are Acrylic chrome with a surface stroke on the
// inner edge; the overlay pane is a transient surface (theme/materials.ts).
const paneChrome = {
  ...acrylicSurfaceStyles,
  borderRight: `${tokens.strokeWidthThin} solid ${materialTokens.strokeSurface}`,
  [forcedColorsMedia]: {
    backgroundColor: "Canvas",
    borderRight: "1px solid CanvasText",
  },
} as const;

const useStyles = makeStyles({
  inlineDrawer: {
    width: "280px",
    flexShrink: 0,
    position: "sticky",
    top: "var(--dg-app-bar-height, 48px)",
    height: "calc(100vh - var(--dg-app-bar-height, 48px))",
    alignSelf: "flex-start",
    ...paneChrome,
  },
  overlayDrawer: {
    width: "280px",
  },
  transparentItem: {
    backgroundColor: tokens.colorTransparentBackground,
    ":hover": { backgroundColor: materialTokens.fillSubtleHover },
    ":active": { backgroundColor: materialTokens.fillSubtlePressed },
  },
  drawerBody: {
    paddingTop: tokens.spacingVerticalXS,
    paddingBottom: tokens.spacingVerticalM,
  },
  itemContent: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    width: "100%",
    gap: tokens.spacingHorizontalS,
  },
  rail: {
    // 4 px gutters + 12 px item padding centre a 20 px icon.
    width: "52px",
    flexShrink: 0,
    position: "sticky",
    top: "var(--dg-app-bar-height, 48px)",
    height: "calc(100vh - var(--dg-app-bar-height, 48px))",
    alignSelf: "flex-start",
    boxSizing: "border-box",
    padding: `${tokens.spacingVerticalXS} ${tokens.spacingHorizontalXS}`,
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalXXS,
    ...paneChrome,
  },
  railItem: {
    paddingLeft: tokens.spacingHorizontalM,
    paddingRight: tokens.spacingHorizontalM,
    // Fluent clips the icon slot and offsets the selection pill for a 260 px
    // pane; the rail needs the badge visible and the pill inside the rail.
    "& .fui-NavItem__icon": { overflow: "visible" },
    "::after": { marginInlineStart: "-10px" },
  },
  railIcon: {
    position: "relative",
    display: "inline-flex",
  },
  railBadge: {
    position: "absolute",
    top: "-6px",
    right: "-10px",
  },
  railDot: {
    position: "absolute",
    top: "-2px",
    right: "-4px",
  },
});

function useActiveNav() {
  const location = useLocation();
  return useMemo(() => resolveActiveNav(location.pathname), [location.pathname]);
}

function useNavigateTo(onNavigate?: () => void) {
  const navigate = useNavigate();
  return (path: string) => (event: MouseEvent<HTMLElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
      return;
    }
    event.preventDefault();
    navigate(path);
    onNavigate?.();
  };
}

const countNoun: Record<"queue" | "unmapped", string> = { queue: "in queue", unmapped: "unmapped" };

function badgeCount(key: NavBadgeKey | undefined, badges: NavBadgeCounts): number {
  if (key === "queue") return badges.queue;
  if (key === "unmapped") return badges.unmapped;
  return 0;
}

function HealthDot({ health, className }: { health: HealthOverallStatusContract; className?: string }) {
  if (health === "healthy") return null;
  return (
    <Badge
      className={className}
      size="extra-small"
      shape="circular"
      color={health === "unhealthy" ? "danger" : "warning"}
      role="img"
      aria-label={`System health: ${healthLabel[health]}`}
    />
  );
}

function LeafCount({ leaf, badges }: { leaf: NavLeaf; badges: NavBadgeCounts }) {
  const count = badgeCount(leaf.badge, badges);
  if (count <= 0) return null;
  return (
    <CounterBadge
      count={count}
      overflowCount={99}
      size="small"
      appearance={leaf.badge === "queue" ? "filled" : "ghost"}
      color={leaf.badge === "queue" ? "brand" : "informative"}
      aria-label={`${count} ${countNoun[leaf.badge === "queue" ? "queue" : "unmapped"]}`}
    />
  );
}

function LeafLabel({ leaf, badges, className }: { leaf: NavLeaf; badges: NavBadgeCounts; className: string }) {
  return (
    <span className={className}>
      <span>{leaf.label}</span>
      <LeafCount leaf={leaf} badges={badges} />
    </span>
  );
}

export interface AppNavDrawerProps {
  type: "inline" | "overlay";
  open: boolean;
  badges: NavBadgeCounts;
  onOpenChange: (open: boolean) => void;
}

/** NavigationView Left (inline, expanded width) and LeftMinimal / compact-expand (overlay). */
export function AppNavDrawer({ type, open, badges, onOpenChange }: AppNavDrawerProps) {
  const styles = useStyles();
  const { selectedValue, selectedCategoryValue } = useActiveNav();
  const navigateTo = useNavigateTo(type === "overlay" ? () => onOpenChange(false) : undefined);
  const itemClass = styles.transparentItem;

  const [openCategories, setOpenCategories] = useState<NavItemValue[]>(() =>
    selectedCategoryValue ? [selectedCategoryValue] : ["library"],
  );

  useEffect(() => {
    if (!selectedCategoryValue) return;
    setOpenCategories((prev) =>
      prev.includes(selectedCategoryValue) ? prev : [...prev, selectedCategoryValue],
    );
  }, [selectedCategoryValue]);

  const handleNavCategoryToggle = (
    _event: Event | SyntheticEvent<Element, Event>,
    data: OnNavItemSelectData,
  ) => {
    const category = data.categoryValue;
    if (!category) return;
    setOpenCategories((prev) =>
      prev.includes(category) ? prev.filter((item) => item !== category) : [...prev, category],
    );
  };

  const renderEntry = (entry: NavEntry, index: number) => {
    if (entry.kind === "divider") return <NavDivider key={`divider-${index}`} />;
    if (entry.kind === "item") {
      return (
        <NavItem
          key={entry.value}
          className={itemClass}
          icon={bundledIcons[entry.value]}
          value={entry.value}
          href={entry.value}
          onClick={navigateTo(entry.value)}
        >
          {entry.label}
        </NavItem>
      );
    }
    // A collapsed category carries its children's counts so they stay visible.
    const hiddenCounts = openCategories.includes(entry.value)
      ? []
      : entry.items.filter((leaf) => badgeCount(leaf.badge, badges) > 0);
    return (
      <NavCategory key={entry.value} value={entry.value}>
        <NavCategoryItem className={itemClass} icon={bundledIcons[entry.value]}>
          <span className={styles.itemContent}>
            <span>{entry.label}</span>
            {entry.badge === "health" ? <HealthDot health={badges.health} /> : null}
            {hiddenCounts.map((leaf) => <LeafCount key={leaf.value} leaf={leaf} badges={badges} />)}
          </span>
        </NavCategoryItem>
        <NavSubItemGroup>
          {entry.items.map((leaf) => (
            <NavSubItem
              key={leaf.value}
              className={itemClass}
              value={leaf.value}
              href={leaf.value}
              onClick={navigateTo(leaf.value)}
            >
              <LeafLabel leaf={leaf} badges={badges} className={styles.itemContent} />
            </NavSubItem>
          ))}
        </NavSubItemGroup>
      </NavCategory>
    );
  };

  return (
    <NavDrawer
      aria-label="Primary navigation"
      type={type}
      open={open}
      multiple
      selectedValue={selectedValue}
      selectedCategoryValue={selectedCategoryValue ?? ""}
      openCategories={openCategories}
      onNavCategoryItemToggle={handleNavCategoryToggle}
      onOpenChange={(_, data) => onOpenChange(data.open)}
      className={type === "inline" ? styles.inlineDrawer : styles.overlayDrawer}
      {...(type === "inline" ? acrylicChromeAttribute : {})}
    >
      {type === "overlay" ? (
        <NavDrawerHeader>
          <Tooltip content="Close navigation" relationship="label">
            <Hamburger onClick={() => onOpenChange(false)} />
          </Tooltip>
        </NavDrawerHeader>
      ) : null}
      <NavDrawerBody className={styles.drawerBody}>{navTree.map(renderEntry)}</NavDrawerBody>
    </NavDrawer>
  );
}

/**
 * NavigationView LeftCompact: one icon per top-level entry, labelled by its
 * tooltip. A category opens its first page and stays selected for every page
 * inside it.
 */
export function AppNavRail({ badges }: { badges: NavBadgeCounts }) {
  const styles = useStyles();
  const { selectedValue, selectedCategoryValue } = useActiveNav();
  const navigateTo = useNavigateTo();
  const railSelected = selectedCategoryValue ?? selectedValue;

  return (
    <nav aria-label="Primary navigation">
      <Nav selectedValue={railSelected} className={styles.rail} {...acrylicChromeAttribute}>
        {navTree.map((entry, index) => {
          if (entry.kind === "divider") return <NavDivider key={`divider-${index}`} />;
          const href = entry.kind === "category" ? entry.items[0].value : entry.value;
          const counted = (entry.kind === "category" ? entry.items : [entry])
            .filter((leaf) => leaf.badge === "queue" || leaf.badge === "unmapped")
            .map((leaf) => ({ count: badgeCount(leaf.badge, badges), noun: countNoun[leaf.badge as "queue" | "unmapped"] }))
            .filter(({ count }) => count > 0);
          const count = counted.reduce((sum, item) => sum + item.count, 0);
          const showDot = entry.badge === "health" && badges.health !== "healthy";
          const label = [
            entry.label,
            ...counted.map((item) => `${item.count} ${item.noun}`),
            showDot ? `System health: ${healthLabel[badges.health]}` : null,
          ].filter(Boolean).join(", ");
          return (
            <Tooltip key={entry.value} content={entry.label} relationship="description" positioning="after">
              <NavItem
                className={mergeClasses(styles.transparentItem, styles.railItem)}
                value={entry.value}
                href={href}
                aria-label={label}
                onClick={navigateTo(href)}
                icon={
                  <span className={styles.railIcon}>
                    {bundledIcons[entry.value]}
                    {count > 0 ? (
                      <CounterBadge className={styles.railBadge} count={count} overflowCount={99} size="small" color="brand" aria-hidden />
                    ) : null}
                    {showDot ? (
                      <Badge className={styles.railDot} size="extra-small" shape="circular" color={badges.health === "unhealthy" ? "danger" : "warning"} aria-hidden />
                    ) : null}
                  </span>
                }
              />
            </Tooltip>
          );
        })}
      </Nav>
    </nav>
  );
}
