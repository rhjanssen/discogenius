import { useNavigate } from "react-router-dom";
import {
  Button,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  MessageBarTitle,
} from "@fluentui/react-components";
import {
  Pause24Filled,
  Pause24Regular,
  Play24Filled,
  Play24Regular,
  bundleIcon,
} from "@fluentui/react-icons";
import { PageHeader } from "@/components/ui/PageHeader";
import { useProviderConnection } from "@/hooks/useProviderConnection";
import { useQueueStatus } from "@/hooks/useQueueStatus";
import { useActivityStyles } from "./activityStyles";
import QueueList from "./QueueList";

const Pause24 = bundleIcon(Pause24Filled, Pause24Regular);
const Play24 = bundleIcon(Play24Filled, Play24Regular);

const DOWNLOADS_DISABLED_REASON = "This server runs with DISCOGENIUS_DISABLE_DOWNLOADS=1, so the queue never starts and cannot be paused.";

export default function QueuePage() {
  const styles = useActivityStyles();
  const navigate = useNavigate();
  const { isPaused, downloadsDisabled, pauseQueue, resumeQueue } = useQueueStatus();
  const { canAccessShell, remoteCatalogAvailable, isSessionExpired } = useProviderConnection();

  return (
    <div className={styles.page}>
      <PageHeader
        title="Queue"
        actions={isPaused ? null : (
          <Button
            appearance="outline"
            icon={<Pause24 />}
            onClick={() => void pauseQueue()}
            disabledFocusable={downloadsDisabled}
            title={downloadsDisabled ? DOWNLOADS_DISABLED_REASON : undefined}
            aria-describedby={downloadsDisabled ? "downloads-disabled" : undefined}
          >
            Pause downloads
          </Button>
        )}
      />
      {canAccessShell && !remoteCatalogAvailable && !isSessionExpired ? (
        <MessageBar intent="warning" layout="multiline">
          <MessageBarBody>
            <MessageBarTitle>No provider connected</MessageBarTitle>
            Downloads, previews and availability are off until you connect one.
          </MessageBarBody>
          <MessageBarActions>
            <Button size="small" onClick={() => navigate("/settings/streaming-providers")}>Connect a provider</Button>
          </MessageBarActions>
        </MessageBar>
      ) : null}
      {downloadsDisabled ? (
        <MessageBar intent="info">
          <MessageBarBody id="downloads-disabled">
            <MessageBarTitle>Downloads are disabled</MessageBarTitle>
            {DOWNLOADS_DISABLED_REASON}
          </MessageBarBody>
        </MessageBar>
      ) : null}
      {isPaused ? (
        <MessageBar intent="warning">
          <MessageBarBody>
            <MessageBarTitle>Downloads are paused</MessageBarTitle>
            Waiting downloads stay in the queue and nothing new starts until you resume.
          </MessageBarBody>
          <MessageBarActions>
            <Button appearance="primary" size="small" icon={<Play24 />} onClick={() => void resumeQueue()}>
              Resume downloads
            </Button>
          </MessageBarActions>
        </MessageBar>
      ) : null}
      <QueueList />
    </div>
  );
}
