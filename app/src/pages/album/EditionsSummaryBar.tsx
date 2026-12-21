import {
  Button,
  Spinner,
  Text,
  makeStyles,
  tokens,
  useRestoreFocusTarget,
} from "@fluentui/react-components";
import { Edit20Regular } from "@fluentui/react-icons";
import type { ReleaseGroupAvailability } from "@/hooks/useAlbumPage";
import {
  audioLibrariesForAvailability,
  librarySlot,
} from "@/pages/album/editionAvailability";

export interface EditionsSummaryBarProps {
  availability: ReleaseGroupAvailability | null;
  isLoading?: boolean;
  decisionLabel?: string | null;
  decisionAction?: string | null;
  fileSourceSummary?: string | null;
  onBackToAutomatic?: () => void;
  onOpenDialog: () => void;
}

const useStyles = makeStyles({
  bar: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: tokens.spacingHorizontalM,
    padding: `${tokens.spacingVerticalS} ${tokens.spacingHorizontalM}`,
    marginBottom: tokens.spacingVerticalM,
    backgroundColor: tokens.colorNeutralBackground1,
    borderRadius: tokens.borderRadiusLarge,
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStrokeAlpha}`,
    boxShadow: tokens.shadow4,
  },
  summaryList: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalXS,
    minWidth: 0,
    flex: "1 1 320px",
  },
  libraryRow: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: tokens.spacingHorizontalS,
    minWidth: 0,
  },
  libraryLabel: {
    fontWeight: tokens.fontWeightSemibold,
    color: tokens.colorNeutralForeground2,
    minWidth: "56px",
  },
  selectionItem: {
    display: "inline-flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: tokens.spacingHorizontalXS,
  },
  editionTitle: {
    fontWeight: tokens.fontWeightSemibold,
    color: tokens.colorNeutralForeground1,
  },
  mutedText: {
    color: tokens.colorNeutralForeground2,
  },
  actions: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: tokens.spacingHorizontalS,
  },
});

export function EditionsSummaryBar({
  availability,
  isLoading = false,
  decisionAction,
  onBackToAutomatic,
  onOpenDialog,
}: EditionsSummaryBarProps) {
  const styles = useStyles();
  const restoreFocusTarget = useRestoreFocusTarget();

  if (isLoading && !availability) {
    return (
      <div className={styles.bar}>
        <div className={styles.libraryRow}>
          <Spinner size="tiny" />
          <Text size={200} className={styles.mutedText}>
            Loading edition…
          </Text>
        </div>
      </div>
    );
  }

  if (!availability || availability.releases.length === 0) {
    return null;
  }

  const audioLibraries = audioLibrariesForAvailability(availability);
  const releaseById = new Map(availability.releases.map((release) => [release.id, release]));

  const summary = audioLibraries.map((library) => {
    const monitored = library.selections.filter((selection) => selection.monitored);
    const slotLabel = library.name || (librarySlot(library) === "spatial" ? "Spatial" : "Stereo");
    const primary = monitored.find((selection) => selection.representative) ?? monitored[0];
    const release = primary ? releaseById.get(primary.editionId) : undefined;
    return `${slotLabel}: ${release?.title ?? "none"}`;
  }).join(" · ");

  return (
    <div className={styles.bar} data-testid="editions-summary-bar">
      <Text size={200} className={styles.mutedText}>
        {summary || "No edition monitored"}
      </Text>

      <div className={styles.actions}>
        {decisionAction === "back_to_automatic" && onBackToAutomatic ? (
          <Button size="small" appearance="subtle" onClick={onBackToAutomatic}>
            Back to automatic
          </Button>
        ) : null}
        <Button
          size="small"
          appearance="secondary"
          icon={<Edit20Regular />}
          onClick={onOpenDialog}
          {...restoreFocusTarget}
        >
          Edit
        </Button>
      </div>
    </div>
  );
}
