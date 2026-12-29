export interface StatusFilters {
  onlyMonitored: boolean;
  onlyUnmonitored: boolean;
  onlyLocked: boolean;
  onlyUnlocked: boolean;
  onlyDownloaded: boolean;
  onlyNotDownloaded: boolean;
}

export const defaultStatusFilters: StatusFilters = {
  onlyMonitored: true,
  onlyUnmonitored: false,
  onlyLocked: false,
  onlyUnlocked: false,
  onlyDownloaded: false,
  onlyNotDownloaded: false,
};

/** The artists page shows everyone in the library, like the artists page of Lidarr. */
export const defaultArtistStatusFilters: StatusFilters = { ...defaultStatusFilters, onlyMonitored: false };

/** The state a pair of filters asks for, or `undefined` when it does not filter. */
export const chosenOf = (only: boolean, onlyNot: boolean): boolean | undefined => only === onlyNot ? undefined : only;

/** A pair with neither or both options on does not filter. */
const allows = (only: boolean, onlyNot: boolean, state: boolean) => only === onlyNot || only === state;

export function matchesStatusFilters(
  filters: StatusFilters,
  item: { monitored: boolean; locked: boolean; downloaded: boolean },
): boolean {
  return allows(filters.onlyMonitored, filters.onlyUnmonitored, item.monitored)
    && allows(filters.onlyLocked, filters.onlyUnlocked, item.locked)
    && allows(filters.onlyDownloaded, filters.onlyNotDownloaded, item.downloaded);
}
