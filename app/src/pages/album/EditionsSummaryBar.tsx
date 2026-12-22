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
  loading: { justifyContent: "flex-start" },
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
  decisionLabel,
  decisionAction,
  onBackToAutomatic,
  onOpenDialog,
}: EditionsSummaryBarProps) {
  const styles = useStyles();
  const restoreFocusTarget = useRestoreFocusTarget();

  const releases = availability?.releases ?? [];
  const loading = isLoading && !availability;
  const canReset = decisionAction === "back_to_automatic" && Boolean(onBackToAutomatic);
  if (!loading && releases.length === 0 && !decisionLabel && !canReset) return null;

  const releaseById = new Map(releases.map((release) => [release.id, release]));
  const summary = (availability ? audioLibrariesForAvailability(availability) : []).map((library) => {
    const monitored = library.selections.filter((selection) => selection.monitored);
    const slotLabel = library.name || (librarySlot(library) === "spatial" ? "Spatial" : "Stereo");
    const primary = monitored.find((selection) => selection.representative) ?? monitored[0];
    const release = primary ? releaseById.get(primary.editionId) : undefined;
    return `${slotLabel}: ${release?.title ?? "none"}`;
  }).join(" · ");

  return (
    <div className={styles.bar} data-testid="editions-summary-bar">
      <div className={styles.summaryList}>
        {loading ? <Spinner size="tiny" label="Loading edition…" labelPosition="after" className={styles.loading} /> : null}
        {releases.length > 0 ? (
          <Text size={200} className={styles.mutedText}>{summary || "No edition monitored"}</Text>
        ) : null}
        {decisionLabel ? <Text size={200} className={styles.mutedText}>{decisionLabel}</Text> : null}
      </div>

      <div className={styles.actions}>
        {canReset ? (
          <Button size="small" appearance="subtle" onClick={onBackToAutomatic}>
            Back to automatic
          </Button>
        ) : null}
        {releases.length > 0 ? (
          <Button
            size="small"
            appearance="secondary"
            icon={<Edit20Regular />}
            onClick={onOpenDialog}
            {...restoreFocusTarget}
          >
            Edit
          </Button>
        ) : null}
      </div>
    </div>
  );
}
