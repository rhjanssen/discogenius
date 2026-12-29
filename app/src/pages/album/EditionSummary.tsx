import { Link, Text, makeStyles, tokens } from "@fluentui/react-components";
import type { ReleaseGroupAvailability } from "@/hooks/useAlbumPage";
import { audioLibrariesForAvailability, librarySlot } from "@/pages/album/editionAvailability";
import { editionTabLabel } from "@/pages/album/editionDisplay";

export interface EditionSummaryProps {
  availability: ReleaseGroupAvailability | null;
  albumTitle: string;
  decisionLabel?: string | null;
  decisionAction?: string | null;
  onBackToAutomatic: () => void;
}

const useStyles = makeStyles({
  root: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "center",
    textAlign: "center",
    columnGap: tokens.spacingHorizontalS,
    rowGap: tokens.spacingVerticalXXS,
    color: tokens.colorNeutralForeground2,
    "@media (min-width: 768px)": { justifyContent: "flex-start", textAlign: "left" },
  },
  text: {
    textAlign: "center",
    "@media (min-width: 768px)": { textAlign: "left" },
  },
});

/** The edition each audio library keeps, or one label when they all keep the same one. */
function monitoredEditions(availability: ReleaseGroupAvailability, albumTitle: string): string | null {
  if (availability.releases.length === 0) return null;
  const releaseById = new Map(availability.releases.map((release) => [release.id, release]));
  const libraries = audioLibrariesForAvailability(availability).map((library) => {
    const monitored = library.selections.filter((selection) => selection.monitored);
    const release = releaseById.get((monitored.find((selection) => selection.representative) ?? monitored[0])?.editionId ?? -1);
    return {
      name: library.name || (librarySlot(library) === "spatial" ? "Spatial" : "Stereo"),
      edition: release ? editionTabLabel({ ...release, trackCount: null }, albumTitle) : null,
    };
  });
  const editions = new Set(libraries.map((library) => library.edition));
  if (editions.size === 1) return libraries[0].edition ?? "No edition monitored";
  return libraries.map((library) => `${library.name}: ${library.edition ?? "none"}`).join(" · ") || null;
}

/** Which edition of the album is kept, and why when that was the user's choice. */
export function EditionSummary({ availability, albumTitle, decisionLabel, decisionAction, onBackToAutomatic }: EditionSummaryProps) {
  const styles = useStyles();
  const editions = availability ? monitoredEditions(availability, albumTitle) : null;
  const canReset = decisionAction === "back_to_automatic";
  if (!editions && !decisionLabel && !canReset) return null;

  return (
    <div className={styles.root} data-testid="edition-summary">
      {editions ? <Text className={styles.text}>{editions}</Text> : null}
      {decisionLabel ? <Text className={styles.text}>{decisionLabel}</Text> : null}
      {canReset ? <Link as="button" onClick={onBackToAutomatic}>Back to automatic</Link> : null}
    </div>
  );
}
