/**
 * Library page toolbar: tabs, sort, filters, selection, and view controls.
 * Extracted from Library.tsx (WP7 frontend lean).
 */
import {
  Button,
  Menu,
  MenuTrigger,
  MenuPopover,
  MenuList,
  MenuItem,
  MenuDivider,
  MenuItemRadio,
  MenuGroup,
  MenuGroupHeader,
  Title1,
  makeStyles,
  tokens,
} from "@fluentui/react-components";
import {
  Grid24Regular,
  AppsListDetail24Regular,
  TextBulletListLtr24Regular,
  ArrowSortUp24Regular,
  ArrowSortDown24Regular,
  CheckmarkCircle24Filled,
  CheckmarkCircle24Regular,
  ArrowImport24Filled,
  ArrowImport24Regular,
  Grid24Filled,
  AppsListDetail24Filled,
  TextBulletListLtr24Filled,
  ArrowSortUp24Filled,
  ArrowSortDown24Filled,
  Filter24Regular,
  Filter24Filled,
  MoreHorizontal24Regular,
  MoreHorizontal24Filled,
  ChevronDown24Regular,
  ChevronDown24Filled,
  bundleIcon,
} from "@fluentui/react-icons";
import type { ReactElement } from "react";
import { useNavigate } from "react-router-dom";
import FilterMenu, { type ProviderFilterOption } from "@/components/FilterMenu";
import type { StatusFilters } from "@/utils/statusFilters";
import type { StreamingProviderStatus } from "@/services/api";
import { useBreakpoint } from "@/hooks/useBreakpoint";
import { LIBRARY_TABS, type LibraryTabKey } from "./libraryTabs";
import { LibraryTaskItems } from "./LibraryTaskItems";

const ChevronDown24 = bundleIcon(ChevronDown24Filled, ChevronDown24Regular);
const Grid24 = bundleIcon(Grid24Filled, Grid24Regular);
const AppsListDetail24 = bundleIcon(AppsListDetail24Filled, AppsListDetail24Regular);
const TextBulletListLtr24 = bundleIcon(TextBulletListLtr24Filled, TextBulletListLtr24Regular);
const ArrowSortUp24 = bundleIcon(ArrowSortUp24Filled, ArrowSortUp24Regular);
const ArrowSortDown24 = bundleIcon(ArrowSortDown24Filled, ArrowSortDown24Regular);
const ArrowImport24 = bundleIcon(ArrowImport24Filled, ArrowImport24Regular);
const CheckmarkCircle24 = bundleIcon(CheckmarkCircle24Filled, CheckmarkCircle24Regular);
const Filter24 = bundleIcon(Filter24Filled, Filter24Regular);
const MoreHorizontal24 = bundleIcon(MoreHorizontal24Filled, MoreHorizontal24Regular);

export type LibrarySortBy = "name" | "releaseDate" | "popularity" | "scannedAt";
export type LibrarySortDirection = "asc" | "desc";
export type LibraryViewMode = "grid" | "list";

const useStyles = makeStyles({
  toolbar: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: tokens.spacingHorizontalS,
  },
  desktopControlsRow: {
    display: "none",
    "@media (min-width: 1200px)": {
      display: "flex",
      alignItems: "center",
      justifyContent: "flex-end",
      gap: tokens.spacingHorizontalS,
      minWidth: 0,
      flex: "0 1 auto",
    },
  },
  mobileControlsRow: {
    display: "flex",
    alignItems: "center",
    justifyContent: "flex-end",
    flex: "0 0 auto",
    "@media (min-width: 1200px)": {
      display: "none",
    },
  },
  title: {
    margin: 0,
    font: "inherit",
  },
  titleButton: {
    minWidth: 0,
    paddingLeft: 0,
    fontSize: tokens.fontSizeBase600,
    lineHeight: tokens.lineHeightBase600,
    fontWeight: tokens.fontWeightSemibold,
    color: tokens.colorNeutralForeground1,
  },
  compactActions: {
    display: "flex",
    alignItems: "center",
    gap: tokens.spacingHorizontalXS,
    flexWrap: "nowrap",
    "@media (max-width: 1199px)": {
      flex: "0 0 auto",
      marginLeft: "auto",
    },
  },
  menuButtonIconOnly: {
    minHeight: "36px",
    "@media (max-width: 1199px)": {
      minHeight: "40px",
      minWidth: "40px",
      paddingLeft: tokens.spacingHorizontalS,
      paddingRight: tokens.spacingHorizontalS,
    },
  },
  mobileHiddenLabel: {
    "@media (max-width: 1199px)": {
      display: "none",
    },
  },
});

export type LibraryToolbarProps = {
  selectedTab: LibraryTabKey;
  importProvider?: StreamingProviderStatus | null;
  onOpenImport: () => void;
  isSelectionMode: boolean;
  onToggleSelectionMode: () => void;
  sortBy: LibrarySortBy;
  sortDirection: LibrarySortDirection;
  onSortByChange: (sortBy: LibrarySortBy) => void;
  onSortDirectionChange: (direction: LibrarySortDirection) => void;
  libraryFilter?: "all" | "stereo" | "spatial" | "video";
  onLibraryFilterChange?: (filter: "all" | "stereo" | "spatial" | "video") => void;
  albumProviderFilter?: string;
  onAlbumProviderFilterChange?: (provider: string | undefined) => void;
  providerFilterOptions?: ProviderFilterOption[];
  albumQualityTierFilter?: string;
  onAlbumQualityTierFilterChange?: (tier: string | undefined) => void;
  statusFilters: StatusFilters;
  onStatusFiltersChange: (filters: StatusFilters) => void;
  showDownloadFilter: boolean;
  showLockFilter: boolean;
  canToggleView: boolean;
  viewMode: LibraryViewMode;
  onViewModeChange: (mode: LibraryViewMode) => void;
};

function LibrarySortMenu({
  selectedTab,
  sortBy,
  sortDirection,
  onSortByChange,
  onSortDirectionChange,
  className,
  mobileHiddenLabelClassName,
  trigger,
}: Pick<
  LibraryToolbarProps,
  "selectedTab" | "sortBy" | "sortDirection" | "onSortByChange" | "onSortDirectionChange"
> & { className?: string; mobileHiddenLabelClassName?: string; trigger?: ReactElement }) {
  const sortDirectionOptions: LibrarySortDirection[] = sortBy === "name" ? ["asc", "desc"] : ["desc", "asc"];
  const getSortDirectionLabel = (dir: LibrarySortDirection) => {
    if (sortBy === "name") return dir === "asc" ? "A → Z" : "Z → A";
    if (sortBy === "popularity") return dir === "asc" ? "Low → High" : "High → Low";
    return dir === "asc" ? "Oldest → Newest" : "Newest → Oldest";
  };

  return (
    <Menu
      checkedValues={{
        sortBy: [sortBy],
        sortDirection: [sortDirection],
      }}
      onCheckedValueChange={(_, data) => {
        if (data.name === "sortBy") {
          const nextSort = data.checkedItems[0] as LibrarySortBy;
          onSortByChange(nextSort);
          onSortDirectionChange(nextSort === "name" ? "asc" : "desc");
        } else if (data.name === "sortDirection") {
          onSortDirectionChange(data.checkedItems[0] as LibrarySortDirection);
        }
      }}
    >
      <MenuTrigger disableButtonEnhancement={Boolean(trigger)}>
        {trigger ?? (
          <Button
            appearance="subtle"
            icon={sortDirection === "asc" ? <ArrowSortUp24 /> : <ArrowSortDown24 />}
            className={className}
            aria-label="Sort library"
            title="Sort library"
          >
            <span className={mobileHiddenLabelClassName}>Sort</span>
          </Button>
        )}
      </MenuTrigger>
      <MenuPopover>
        <MenuList>
          <MenuGroup>
            <MenuGroupHeader>Sort By</MenuGroupHeader>
            <MenuItemRadio name="sortBy" value="name">
              Alphabetical
            </MenuItemRadio>
            <MenuItemRadio name="sortBy" value="releaseDate">
              {selectedTab === "artists" ? "Date Added" : "Release Date"}
            </MenuItemRadio>
            <MenuItemRadio name="sortBy" value="popularity">
              Popularity
            </MenuItemRadio>
            <MenuItemRadio name="sortBy" value="scannedAt">
              Last Scanned
            </MenuItemRadio>
          </MenuGroup>
          <MenuDivider />
          <MenuGroup>
            <MenuGroupHeader>Direction</MenuGroupHeader>
            {sortDirectionOptions.map((dir) => (
              <MenuItemRadio key={dir} name="sortDirection" value={dir}>
                {getSortDirectionLabel(dir)}
              </MenuItemRadio>
            ))}
          </MenuGroup>
        </MenuList>
      </MenuPopover>
    </Menu>
  );
}

function LibraryMobileActionsMenu(props: LibraryToolbarProps) {
  const styles = useStyles();
  const {
    selectedTab,
    importProvider,
    onOpenImport,
    isSelectionMode,
    onToggleSelectionMode,
    sortBy,
    sortDirection,
    onSortByChange,
    onSortDirectionChange,
    libraryFilter,
    onLibraryFilterChange,
    albumProviderFilter,
    onAlbumProviderFilterChange,
    providerFilterOptions,
    albumQualityTierFilter,
    onAlbumQualityTierFilterChange,
    statusFilters,
    onStatusFiltersChange,
    showDownloadFilter,
    showLockFilter,
    canToggleView,
    viewMode,
    onViewModeChange,
  } = props;
  const showProviderFilters = selectedTab === "albums" || selectedTab === "tracks" || selectedTab === "videos";
  const showQualityTierFilter = selectedTab === "albums" || selectedTab === "tracks";
  const switchingToList = viewMode === "grid";
  const targetLabel = switchingToList ? (selectedTab === "artists" ? "Table" : "List") : "Grid";
  const targetIcon = switchingToList
    ? (selectedTab === "artists" ? <TextBulletListLtr24 /> : <AppsListDetail24 />)
    : <Grid24 />;

  return (
    <Menu>
      <MenuTrigger disableButtonEnhancement>
        <Button
          appearance="subtle"
          icon={<MoreHorizontal24 />}
          className={styles.menuButtonIconOnly}
          aria-label="Library actions"
          title="Library actions"
        />
      </MenuTrigger>
      <MenuPopover>
        <MenuList>
          {importProvider ? (
            <MenuItem icon={<ArrowImport24 />} onClick={onOpenImport}>
              Import artists
            </MenuItem>
          ) : null}
          <MenuItem icon={<CheckmarkCircle24 />} onClick={onToggleSelectionMode}>
            {isSelectionMode ? "Stop selecting" : `Select ${selectedTab}`}
          </MenuItem>
          <LibrarySortMenu
            selectedTab={selectedTab}
            sortBy={sortBy}
            sortDirection={sortDirection}
            onSortByChange={onSortByChange}
            onSortDirectionChange={onSortDirectionChange}
            trigger={(
              <MenuItem icon={sortDirection === "asc" ? <ArrowSortUp24 /> : <ArrowSortDown24 />}>
                Sort
              </MenuItem>
            )}
          />
          <FilterMenu
            libraryFilter={libraryFilter}
            onLibraryFilterChange={onLibraryFilterChange}
            providerFilter={showProviderFilters ? albumProviderFilter : undefined}
            onProviderFilterChange={showProviderFilters ? onAlbumProviderFilterChange : undefined}
            providerOptions={showProviderFilters ? providerFilterOptions : undefined}
            qualityTierFilter={showQualityTierFilter ? albumQualityTierFilter : undefined}
            onQualityTierFilterChange={showQualityTierFilter ? onAlbumQualityTierFilterChange : undefined}
            statusFilters={statusFilters}
            onStatusFiltersChange={onStatusFiltersChange}
            showDownloadFilter={showDownloadFilter}
            showLockFilter={showLockFilter}
            trigger={<MenuItem icon={<Filter24 />}>Filters</MenuItem>}
          />
          {canToggleView ? (
            <>
              <MenuDivider />
              <MenuItem
                icon={targetIcon}
                onClick={() => onViewModeChange(switchingToList ? "list" : "grid")}
              >
                Switch to {targetLabel.toLowerCase()} view
              </MenuItem>
            </>
          ) : null}
          <MenuDivider />
          <LibraryTaskItems />
        </MenuList>
      </MenuPopover>
    </Menu>
  );
}

function LibraryControlActions(props: LibraryToolbarProps & { className?: string; mobileHiddenLabelClassName?: string }) {
  const styles = useStyles();
  const {
    selectedTab,
    importProvider,
    onOpenImport,
    isSelectionMode,
    onToggleSelectionMode,
    sortBy,
    sortDirection,
    onSortByChange,
    onSortDirectionChange,
    libraryFilter,
    onLibraryFilterChange,
    albumProviderFilter,
    onAlbumProviderFilterChange,
    providerFilterOptions,
    albumQualityTierFilter,
    onAlbumQualityTierFilterChange,
    statusFilters,
    onStatusFiltersChange,
    showDownloadFilter,
    showLockFilter,
    canToggleView,
    viewMode,
    onViewModeChange,
    className,
    mobileHiddenLabelClassName,
  } = props;
  const showProviderFilters = selectedTab === "albums" || selectedTab === "tracks" || selectedTab === "videos";
  const showQualityTierFilter = selectedTab === "albums" || selectedTab === "tracks";

  return (
    <div className={styles.compactActions}>
      {importProvider ? (
        <Button
          appearance="subtle"
          icon={<ArrowImport24 />}
          onClick={onOpenImport}
          className={className}
          title="Import artists from a connected service"
          aria-label="Import artists"
        >
          <span className={mobileHiddenLabelClassName}>Import</span>
        </Button>
      ) : null}
      <Button
        appearance="subtle"
        icon={<CheckmarkCircle24 />}
        onClick={onToggleSelectionMode}
        className={className}
        title={isSelectionMode ? "Stop selecting" : `Select ${selectedTab}`}
        aria-label={isSelectionMode ? "Stop selecting" : `Select ${selectedTab}`}
        aria-pressed={isSelectionMode}
      >
        <span className={mobileHiddenLabelClassName}>{isSelectionMode ? "Done" : "Select"}</span>
      </Button>
      <LibrarySortMenu
        selectedTab={selectedTab}
        sortBy={sortBy}
        sortDirection={sortDirection}
        onSortByChange={onSortByChange}
        onSortDirectionChange={onSortDirectionChange}
        className={className}
        mobileHiddenLabelClassName={mobileHiddenLabelClassName}
      />
      <FilterMenu
        libraryFilter={libraryFilter}
        onLibraryFilterChange={onLibraryFilterChange}
        providerFilter={showProviderFilters ? albumProviderFilter : undefined}
        onProviderFilterChange={showProviderFilters ? onAlbumProviderFilterChange : undefined}
        providerOptions={showProviderFilters ? providerFilterOptions : undefined}
        qualityTierFilter={showQualityTierFilter ? albumQualityTierFilter : undefined}
        onQualityTierFilterChange={showQualityTierFilter ? onAlbumQualityTierFilterChange : undefined}
        statusFilters={statusFilters}
        onStatusFiltersChange={onStatusFiltersChange}
        showDownloadFilter={showDownloadFilter}
        showLockFilter={showLockFilter}
        className={className}
        hideLabelOnMobile
      />
      {canToggleView ? (() => {
        // Show the view the button switches TO (not the current one), so the
        // label/icon tell the user where they are going. The artist tab's
        // detailed row view is a "Table" (Lidarr's term) rather than a compact
        // "List", and uses the bullet-list glyph to distinguish it.
        const switchingToList = viewMode === "grid";
        const isArtists = selectedTab === "artists";
        const targetLabel = switchingToList ? (isArtists ? "Table" : "List") : "Grid";
        const targetIcon = switchingToList
          ? (isArtists ? <TextBulletListLtr24 /> : <AppsListDetail24 />)
          : <Grid24 />;
        return (
          <Button
            appearance="subtle"
            icon={targetIcon}
            onClick={() => onViewModeChange(switchingToList ? "list" : "grid")}
            className={className}
            title={`Switch to ${targetLabel.toLowerCase()} view`}
            aria-label={`Switch to ${targetLabel.toLowerCase()} view`}
          >
            <span className={mobileHiddenLabelClassName}>
              {targetLabel}
            </span>
          </Button>
        );
      })() : null}
      <Menu>
        <MenuTrigger disableButtonEnhancement>
          <Button appearance="subtle" icon={<MoreHorizontal24 />} className={className} aria-label="Library tasks" title="Library tasks" />
        </MenuTrigger>
        <MenuPopover>
          <MenuList>
            <LibraryTaskItems />
          </MenuList>
        </MenuPopover>
      </Menu>
    </div>
  );
}

export function LibraryToolbar(props: LibraryToolbarProps): ReactElement {
  const styles = useStyles();
  const navigate = useNavigate();
  const breakpoint = useBreakpoint();
  const currentTab = LIBRARY_TABS.find((tab) => tab.key === props.selectedTab) ?? LIBRARY_TABS[0];

  return (
    <div className={styles.toolbar}>
      {breakpoint === "compact" ? (
        // Without a pane or rail the title is the switch between the views.
        <h1 className={styles.title}>
          <Menu checkedValues={{ view: [currentTab.key] }}>
            <MenuTrigger disableButtonEnhancement>
              <Button appearance="transparent" className={styles.titleButton} icon={<ChevronDown24 />} iconPosition="after">
                {currentTab.label}
              </Button>
            </MenuTrigger>
            <MenuPopover>
              <MenuList>
                {LIBRARY_TABS.map((tab) => (
                  <MenuItemRadio key={tab.key} name="view" value={tab.key} onClick={() => navigate(tab.path)}>
                    {tab.label}
                  </MenuItemRadio>
                ))}
              </MenuList>
            </MenuPopover>
          </Menu>
        </h1>
      ) : (
        <Title1 as="h1">{currentTab.label}</Title1>
      )}

      <div className={styles.mobileControlsRow}>
        <LibraryMobileActionsMenu {...props} />
      </div>

      <div className={styles.desktopControlsRow}>
        <LibraryControlActions
          {...props}
          className={styles.menuButtonIconOnly}
          mobileHiddenLabelClassName={styles.mobileHiddenLabel}
        />
      </div>
    </div>
  );
}
