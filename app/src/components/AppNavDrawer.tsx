import { Fragment, type MouseEvent, type ReactElement } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  Badge,
  CounterBadge,
  Hamburger,
  Nav,
  NavDivider,
  NavDrawer,
  NavDrawerBody,
  NavDrawerHeader,
  NavItem,
  NavSectionHeader,
  Tooltip,
  makeStyles,
  mergeClasses,
  tokens,
} from "@fluentui/react-components";
import {
  Album20Filled,
  Album20Regular,
  ArrowDownload20Filled,
  ArrowDownload20Regular,
  DocumentSearch20Filled,
  DocumentSearch20Regular,
  HeartPulse20Filled,
  HeartPulse20Regular,
  History20Filled,
  History20Regular,
  MusicNote220Filled,
  MusicNote220Regular,
  Person20Filled,
  Person20Regular,
  Settings20Filled,
  Settings20Regular,
  Save20Filled,
  Save20Regular,
  TaskListLtr20Filled,
  TaskListLtr20Regular,
  Video20Filled,
  Video20Regular,
  CircleHint20Filled,
  CompassNorthwest20Filled,
  CompassNorthwest20Regular,
  CircleHint20Regular,
  bundleIcon,
} from "@fluentui/react-icons";
import type { HealthOverallStatusContract } from "@contracts/system-status";
import { acrylicFillStyles } from "@/theme/materials";
import { materialTokens } from "@/theme/theme";
import { navSections, resolveActiveNav, type NavBadgeKey, type NavLeaf } from "./navRoutes";

const Person20 = bundleIcon(Person20Filled, Person20Regular);
const Album20 = bundleIcon(Album20Filled, Album20Regular);
const MusicNote220 = bundleIcon(MusicNote220Filled, MusicNote220Regular);
const Video20 = bundleIcon(Video20Filled, Video20Regular);
const CompassNorthwest20 = bundleIcon(CompassNorthwest20Filled, CompassNorthwest20Regular);
const CircleHint20 = bundleIcon(CircleHint20Filled, CircleHint20Regular);
const DocumentSearch20 = bundleIcon(DocumentSearch20Filled, DocumentSearch20Regular);
const ArrowDownload20 = bundleIcon(ArrowDownload20Filled, ArrowDownload20Regular);
const History20 = bundleIcon(History20Filled, History20Regular);
const Save20 = bundleIcon(Save20Filled, Save20Regular);
const TaskListLtr20 = bundleIcon(TaskListLtr20Filled, TaskListLtr20Regular);
const HeartPulse20 = bundleIcon(HeartPulse20Filled, HeartPulse20Regular);
const Settings20 = bundleIcon(Settings20Filled, Settings20Regular);
const icons: Record<string, ReactElement> = {
  "/": <Person20 />,
  "/albums": <Album20 />,
  "/tracks": <MusicNote220 />,
  "/videos": <Video20 />,
  "/wanted/missing": <CircleHint20 />,
  "/discover": <CompassNorthwest20 />,
  "/unmapped": <DocumentSearch20 />,
  "/activity/queue": <ArrowDownload20 />,
  "/activity/history": <History20 />,
  "/system/tasks": <TaskListLtr20 />,
  "/system/backups": <Save20 />,
  "/system/status": <HeartPulse20 />,
  "/settings": <Settings20 />,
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

// The inline pane and rail are Acrylic chrome, unblurred because only the
// base is beneath them; the content layer's stroke draws their inner edge.
// The overlay pane is a transient surface (theme/materials.ts).
const useStyles = makeStyles({
  inlineDrawer: {
    width: "280px",
    flexShrink: 0,
    position: "sticky",
    top: "var(--dg-app-bar-height, 48px)",
    height: "calc(100vh - var(--dg-app-bar-height, 48px))",
    alignSelf: "flex-start",
    ...acrylicFillStyles,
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
    ...acrylicFillStyles,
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
    // Fluent stacks the filled and regular glyph in this grid area.
    display: "grid",
    gridTemplateAreas: "'overlay-area'",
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
  return resolveActiveNav(location.pathname);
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
      {leaf.badge === "health" ? <HealthDot health={badges.health} /> : null}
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
  const selectedValue = useActiveNav();
  const navigateTo = useNavigateTo(type === "overlay" ? () => onOpenChange(false) : undefined);

  return (
    <NavDrawer
      aria-label="Primary navigation"
      type={type}
      open={open}
      selectedValue={selectedValue}
      onOpenChange={(_, data) => onOpenChange(data.open)}
      className={type === "inline" ? styles.inlineDrawer : styles.overlayDrawer}
    >
      {type === "overlay" ? (
        <NavDrawerHeader>
          <Tooltip content="Close navigation" relationship="label">
            <Hamburger onClick={() => onOpenChange(false)} />
          </Tooltip>
        </NavDrawerHeader>
      ) : null}
      <NavDrawerBody className={styles.drawerBody}>
        {navSections.map((section) => (
          <Fragment key={section.label}>
            <NavSectionHeader>{section.label}</NavSectionHeader>
            {section.items.map((leaf) => (
              <NavItem
                key={leaf.value}
                className={styles.transparentItem}
                icon={icons[leaf.value]}
                value={leaf.value}
                href={leaf.value}
                onClick={navigateTo(leaf.value)}
              >
                <LeafLabel leaf={leaf} badges={badges} className={styles.itemContent} />
              </NavItem>
            ))}
          </Fragment>
        ))}
      </NavDrawerBody>
    </NavDrawer>
  );
}

/** NavigationView LeftCompact: the same destinations as icons, labelled by their tooltips. */
export function AppNavRail({ badges }: { badges: NavBadgeCounts }) {
  const styles = useStyles();
  const selectedValue = useActiveNav();
  const navigateTo = useNavigateTo();

  return (
    <nav aria-label="Primary navigation">
      <Nav selectedValue={selectedValue} className={styles.rail}>
        {navSections.map((section, index) => (
          <Fragment key={section.label}>
            {index > 0 ? <NavDivider /> : null}
            {section.items.map((leaf) => {
              const count = badgeCount(leaf.badge, badges);
              const showDot = leaf.badge === "health" && badges.health !== "healthy";
              const label = [
                leaf.label,
                count > 0 ? `${count} ${countNoun[leaf.badge as "queue" | "unmapped"]}` : null,
                showDot ? `System health: ${healthLabel[badges.health]}` : null,
              ].filter(Boolean).join(", ");
              return (
                <Tooltip key={leaf.value} content={leaf.label} relationship="description" positioning="after">
                  <NavItem
                    className={mergeClasses(styles.transparentItem, styles.railItem)}
                    value={leaf.value}
                    href={leaf.value}
                    aria-label={label}
                    onClick={navigateTo(leaf.value)}
                    icon={
                      <span className={styles.railIcon}>
                        {icons[leaf.value]}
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
          </Fragment>
        ))}
      </Nav>
    </nav>
  );
}
