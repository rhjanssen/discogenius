import { Fragment } from "react";
import {
  Button,
  Caption1,
  Divider,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  MessageBarTitle,
  Spinner,
  Switch,
  Text,
  makeStyles,
  tokens,
} from "@fluentui/react-components";
import { Pause20Filled, Pause20Regular, Play20Filled, Play20Regular, bundleIcon } from "@fluentui/react-icons";
import type { SystemTaskContract } from "@contracts/system-task";
import { SettingsSection } from "@/components/settings/SettingsSection";
import { ErrorState } from "@/components/ui/ContentState";
import { PageHeader } from "@/components/ui/PageHeader";
import { useSystemTasks } from "@/hooks/useSystemTasks";
import CommandList from "@/pages/activity/CommandList";
import { formatRelativeTime } from "@/pages/activity/activityUtils";
import { cardSurfaceStyles } from "@/theme/materials";

const Pause20 = bundleIcon(Pause20Filled, Pause20Regular);
const Play20 = bundleIcon(Play20Filled, Play20Regular);

const useStyles = makeStyles({
  page: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalXXL,
  },
  card: { ...cardSurfaceStyles },
  row: {
    display: "flex",
    alignItems: "center",
    columnGap: tokens.spacingHorizontalL,
    rowGap: tokens.spacingVerticalXS,
    padding: `${tokens.spacingVerticalM} ${tokens.spacingHorizontalL}`,
    "@media (max-width: 640px)": { flexWrap: "wrap" },
  },
  main: {
    display: "flex",
    flexDirection: "column",
    flex: "1 1 280px",
    minWidth: 0,
  },
  muted: { color: tokens.colorNeutralForeground3 },
  times: {
    display: "flex",
    flexDirection: "column",
    flex: "0 0 240px",
  },
  actions: {
    display: "flex",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: tokens.spacingHorizontalS,
    marginLeft: "auto",
  },
});

function formatInterval(minutes: number | null): string {
  if (minutes === null) return "";
  if (minutes % 10_080 === 0) return minutes === 10_080 ? "Weekly" : `Every ${minutes / 10_080} weeks`;
  if (minutes % 1_440 === 0) return minutes === 1_440 ? "Daily" : `Every ${minutes / 1_440} days`;
  if (minutes % 60 === 0) return minutes === 60 ? "Hourly" : `Every ${minutes / 60} hours`;
  return `Every ${minutes} minutes`;
}

function formatNextRun(task: SystemTaskContract): string {
  if (task.enabled === false) return "Off";
  if (!task.nextExecution) return "Next run not planned";
  const next = new Date(task.nextExecution);
  if (next.getTime() <= Date.now()) return "Due now";
  return `Next ${next.toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" })}`;
}

function formatLastRun(task: SystemTaskContract): string {
  if (!task.lastExecution) return "Has not run yet";
  const when = formatRelativeTime(task.lastExecution);
  return task.lastExecutionStatus === "failed" ? `Failed ${when}` : `Last run ${when}`;
}

function TaskRows({ tasks, runningTaskId, onRun, onToggle }: {
  tasks: SystemTaskContract[];
  runningTaskId: string | null;
  onRun: (id: string) => void;
  onToggle?: (id: string, enabled: boolean) => void;
}) {
  const styles = useStyles();
  return (
    <div className={styles.card}>
      {tasks.map((task, index) => (
        <Fragment key={task.id}>
          {index > 0 ? <Divider /> : null}
          <div className={styles.row}>
            <div className={styles.main}>
              <Text weight="semibold">{task.name}</Text>
              <Caption1 className={styles.muted}>{task.description}</Caption1>
            </div>
            <div className={styles.times}>
              {task.kind === "scheduled" ? (
                <Caption1>{`${formatInterval(task.intervalMinutes)} · ${formatNextRun(task)}`}</Caption1>
              ) : null}
              <Caption1 className={styles.muted}>{formatLastRun(task)}</Caption1>
            </div>
            <div className={styles.actions}>
              {onToggle ? (
                <Switch
                  checked={task.enabled ?? false}
                  aria-label={`Run ${task.name} on schedule`}
                  onChange={(_, data) => onToggle(task.id, data.checked)}
                />
              ) : null}
              <Button
                icon={task.active ? <Spinner size="extra-tiny" /> : <Play20 />}
                disabled={!task.canRunNow || task.active || runningTaskId === task.id}
                aria-label={`Run ${task.name} now`}
                onClick={() => onRun(task.id)}
              >
                {task.active ? "Running" : "Run now"}
              </Button>
            </div>
          </div>
        </Fragment>
      ))}
    </div>
  );
}

export default function TasksPage() {
  const styles = useStyles();
  const {
    scheduledTasks, manualTasks, isLoading, errorMessage, refetch, isRunningTaskId, runTask, updateTask,
    isPaused, isChangingPause, setPaused,
  } = useSystemTasks();
  // The mutations report failures in a toast.
  const run = (id: string) => void runTask(id).catch(() => undefined);
  const toggle = (id: string, enabled: boolean) => void updateTask(id, { enabled }).catch(() => undefined);

  return (
    <div className={styles.page}>
      <PageHeader
        title="Tasks"
        actions={isPaused ? null : (
          <Button icon={<Pause20 />} disabled={isChangingPause} onClick={() => setPaused(true)}>Pause tasks</Button>
        )}
      />
      {isPaused ? (
        <MessageBar intent="warning">
          <MessageBarBody>
            <MessageBarTitle>Tasks are paused</MessageBarTitle>
            Refreshing, curation, conversion and maintenance wait in the queue until you resume. Downloads have their own
            pause on the Queue page.
          </MessageBarBody>
          <MessageBarActions>
            <Button appearance="primary" size="small" icon={<Play20 />} disabled={isChangingPause} onClick={() => setPaused(false)}>
              Resume tasks
            </Button>
          </MessageBarActions>
        </MessageBar>
      ) : null}
      <CommandList>
        {isLoading ? (
          <Spinner label="Loading tasks…" />
        ) : errorMessage && scheduledTasks.length === 0 ? (
          <ErrorState
            title="Tasks unavailable"
            description={errorMessage}
            minHeight="220px"
            actions={<Button appearance="primary" onClick={() => void refetch()}>Retry</Button>}
          />
        ) : (
          <>
            <SettingsSection id="scheduled-tasks" title="Scheduled" description="Maintenance Discogenius runs by itself.">
              <TaskRows tasks={scheduledTasks} runningTaskId={isRunningTaskId} onRun={run} onToggle={toggle} />
            </SettingsSection>
            <SettingsSection id="manual-tasks" title="On demand" description="These run only when you start them.">
              <TaskRows tasks={manualTasks} runningTaskId={isRunningTaskId} onRun={run} />
            </SettingsSection>
          </>
        )}
      </CommandList>
    </div>
  );
}
