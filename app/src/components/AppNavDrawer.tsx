import { useEffect, useMemo, useState, type MouseEvent, type SyntheticEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  CounterBadge,
  Hamburger,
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
  AppsList20Filled,
  AppsList20Regular,
  Bookmark20Filled,
  Bookmark20Regular,
  CompassNorthwest20Filled,
  CompassNorthwest20Regular,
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

const LibraryIcon = bundleIcon(Library20Filled, Library20Regular);
const WantedIcon = bundleIcon(Bookmark20Filled, Bookmark20Regular);
const ActivityIcon = bundleIcon(Pulse20Filled, Pulse20Regular);
const DiscoverIcon = bundleIcon(CompassNorthwest20Filled, CompassNorthwest20Regular);
const PlaylistsIcon = bundleIcon(AppsList20Filled, AppsList20Regular);
const SettingsIcon = bundleIcon(Settings20Filled, Settings20Regular);
const SystemIcon = bundleIcon(HeartPulse20Filled, HeartPulse20Regular);

import { resolveActiveNav } from "./navRoutes";

const useStyles = makeStyles({
  drawer: {
    width: "240px",
    flexShrink: 0,
    backgroundColor: tokens.colorNeutralBackgroundAlpha2,
    backdropFilter: "blur(30px) saturate(125%)",
    WebkitBackdropFilter: "blur(30px) saturate(125%)",
    borderRight: `1px solid ${tokens.colorNeutralStroke2}`,
    "@media (forced-colors: active)": {
      backdropFilter: "none",
      WebkitBackdropFilter: "none",
      borderRight: "1px solid CanvasText",
    },
  },
  inlineDrawer: {
    position: "sticky",
    top: `var(--dg-app-bar-height, 56px)`,
    height: `calc(100vh - var(--dg-app-bar-height, 56px))`,
    alignSelf: "flex-start",
  },
  drawerHeader: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    paddingBottom: tokens.spacingVerticalXS,
  },
  drawerBody: {
    paddingTop: tokens.spacingVerticalXS,
    paddingBottom: tokens.spacingVerticalM,
  },
  subItemContent: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    width: "100%",
    gap: tokens.spacingHorizontalS,
  },
  badge: {
    marginLeft: "auto",
  },
});

export interface AppNavDrawerProps {
  open: boolean;
  isDesktop: boolean;
  queueCount: number;
  onOpenChange: (open: boolean) => void;
}

export function AppNavDrawer({
  open,
  isDesktop,
  queueCount,
  onOpenChange,
}: AppNavDrawerProps) {
  const styles = useStyles();
  const location = useLocation();
  const navigate = useNavigate();

  const { selectedValue, selectedCategoryValue } = useMemo(
    () => resolveActiveNav(location.pathname),
    [location.pathname],
  );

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

  const handleNavigate = (path: string) => (event: MouseEvent<HTMLElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
      return;
    }
    event.preventDefault();
    navigate(path);
    if (!isDesktop) {
      onOpenChange(false);
    }
  };

  return (
    <NavDrawer
      aria-label="Primary navigation"
      type={isDesktop ? "inline" : "overlay"}
      open={open}
      multiple
      selectedValue={selectedValue}
      selectedCategoryValue={selectedCategoryValue ?? ""}
      openCategories={openCategories}
      onNavCategoryItemToggle={handleNavCategoryToggle}
      onOpenChange={(_, data) => onOpenChange(data.open)}
      className={mergeClasses(styles.drawer, isDesktop && styles.inlineDrawer)}
    >
      {!isDesktop ? (
        <NavDrawerHeader className={styles.drawerHeader}>
          <Tooltip content="Close navigation" relationship="label">
            <Hamburger onClick={() => onOpenChange(false)} aria-label="Close navigation" />
          </Tooltip>
        </NavDrawerHeader>
      ) : null}

      <NavDrawerBody className={styles.drawerBody}>
        <NavCategory value="library">
          <NavCategoryItem icon={<LibraryIcon />}>Library</NavCategoryItem>
          <NavSubItemGroup>
            <NavSubItem value="/" href="/" onClick={handleNavigate("/")}>
              Browse
            </NavSubItem>
            <NavSubItem value="/unmapped" href="/unmapped" onClick={handleNavigate("/unmapped")}>
              Unmapped Files
            </NavSubItem>
          </NavSubItemGroup>
        </NavCategory>

        <NavCategory value="wanted">
          <NavCategoryItem icon={<WantedIcon />}>Wanted</NavCategoryItem>
          <NavSubItemGroup>
            <NavSubItem
              value="/wanted/missing"
              href="/wanted/missing"
              onClick={handleNavigate("/wanted/missing")}
            >
              Missing
            </NavSubItem>
            <NavSubItem
              value="/wanted/upgrades"
              href="/wanted/upgrades"
              onClick={handleNavigate("/wanted/upgrades")}
            >
              Upgrades
            </NavSubItem>
          </NavSubItemGroup>
        </NavCategory>

        <NavCategory value="activity">
          <NavCategoryItem icon={<ActivityIcon />}>Activity</NavCategoryItem>
          <NavSubItemGroup>
            <NavSubItem
              value="/activity/queue"
              href="/activity/queue"
              onClick={handleNavigate("/activity/queue")}
            >
              <span className={styles.subItemContent}>
                <span>Queue</span>
                {queueCount > 0 ? (
                  <CounterBadge
                    className={styles.badge}
                    count={queueCount}
                    overflowCount={99}
                    size="small"
                    appearance="filled"
                    color="brand"
                  />
                ) : null}
              </span>
            </NavSubItem>
            <NavSubItem
              value="/activity/history"
              href="/activity/history"
              onClick={handleNavigate("/activity/history")}
            >
              History
            </NavSubItem>
            <NavSubItem
              value="/activity/tasks"
              href="/activity/tasks"
              onClick={handleNavigate("/activity/tasks")}
            >
              Tasks
            </NavSubItem>
          </NavSubItemGroup>
        </NavCategory>

        <NavItem
          icon={<DiscoverIcon />}
          value="/discover"
          href="/discover"
          onClick={handleNavigate("/discover")}
        >
          Discover
        </NavItem>

        <NavItem
          icon={<PlaylistsIcon />}
          value="/playlists"
          href="/playlists"
          onClick={handleNavigate("/playlists")}
        >
          Playlists
        </NavItem>

        <NavDivider />

        <NavItem
          icon={<SettingsIcon />}
          value="/settings"
          href="/settings"
          onClick={handleNavigate("/settings")}
        >
          Settings
        </NavItem>

        <NavCategory value="system">
          <NavCategoryItem icon={<SystemIcon />}>System</NavCategoryItem>
          <NavSubItemGroup>
            <NavSubItem
              value="/system/status"
              href="/system/status"
              onClick={handleNavigate("/system/status")}
            >
              Status
            </NavSubItem>
            <NavSubItem
              value="/system/tasks"
              href="/system/tasks"
              onClick={handleNavigate("/system/tasks")}
            >
              Scheduled Tasks
            </NavSubItem>
          </NavSubItemGroup>
        </NavCategory>
      </NavDrawerBody>
    </NavDrawer>
  );
}
