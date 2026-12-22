import { db } from "../../database.js";
import type {
  SystemTaskCategoryContract,
  SystemTaskContract,
  SystemTaskRiskContract,
} from "../../contracts/system-task.js";
import { CommandManager } from "./command.js";
import {
  findScheduledSystemTaskDefinitionById,
  getVisibleSystemTaskDefinitions,
  runCommandByName as runRegistryCommandByName,
  runSystemTaskById as runRegistrySystemTaskById,
  type SystemTaskDefinition,
} from "./command-registry.js";
import {
  getScheduledTaskSnapshots,
  updateMonitoringConfig,
  updateScheduledTask,
  type ScheduledTaskKey,
} from "./scheduler.js";
import {CommandQueueManager, type CommandName} from "./command-queue-manager.js";

function normalizeTaskId(value: string): string {
  return String(value || "").trim().toLowerCase();
}

type RunTimes = Pick<SystemTaskContract,
  "lastQueuedTime" | "lastStartTime" | "lastExecution" | "lastExecutionStatus" | "lastSuccessTime" | "lastFailureTime">;

/** One index lookup per status and time; the history of a busy task is thousands of rows. */
function getRunTimes(taskName: string): RunTimes {
  const latest = (column: string) => `(
    SELECT MAX(${column}) FROM commands WHERE commands.status = state.status AND commands.name = @taskName
  )`;
  const rows = db.prepare(`
    SELECT state.status, ${latest("created_at")} AS created, ${latest("started_at")} AS started, ${latest("completed_at")} AS completed
    FROM (
      SELECT 'queued' AS status UNION ALL SELECT 'started' UNION ALL SELECT 'completed'
      UNION ALL SELECT 'failed' UNION ALL SELECT 'cancelled'
    ) state
  `).all({ taskName }) as Array<{
    status: string; created: string | null; started: string | null; completed: string | null;
  }>;
  const newest = (times: Array<string | null>) => times.reduce((last, time) => (time && (!last || time > last) ? time : last), null);
  const finished = (status: string) => rows.find((row) => row.status === status)?.completed ?? null;
  const lastExecution = newest([finished("completed"), finished("failed"), finished("cancelled")]);

  return {
    lastQueuedTime: newest(rows.map((row) => row.created)),
    lastStartTime: newest(rows.map((row) => row.started)),
    lastExecution,
    lastExecutionStatus: lastExecution
      ? (["completed", "failed", "cancelled"] as const).find((status) => finished(status) === lastExecution) ?? null
      : null,
    lastSuccessTime: finished("completed"),
    lastFailureTime: finished("failed"),
  };
}

function isTaskActive(taskName: string) {
  return CommandQueueManager.listJobsByTypesAndStatuses(
    [taskName as CommandName],
    ["queued", "started"],
    1,
    0,
    { orderBy: "execution" },
  ).length > 0;
}

function mapScheduledTask(snapshot: ReturnType<typeof getScheduledTaskSnapshots>[number]): SystemTaskContract {
  const metadata = findScheduledSystemTaskDefinitionById(snapshot.key);
  const definition = CommandManager.getDefinition(snapshot.taskName);

  return {
    id: snapshot.key,
    kind: "scheduled",
    name: snapshot.name,
    description: metadata?.description || snapshot.name,
    taskName: snapshot.taskName,
    commandName: metadata?.commandName ?? null,
    category: metadata?.category ?? "maintenance",
    riskLevel: metadata?.riskLevel ?? "medium",
    canRunNow: Boolean(metadata),
    requiresDiskAccess: definition.requiresDiskAccess,
    isExclusive: definition.isExclusive,
    isTypeExclusive: definition.isTypeExclusive,
    isLongRunning: definition.isLongRunning,
    intervalMinutes: snapshot.intervalMinutes,
    enabled: snapshot.enabled,
    active: snapshot.active,
    ...getRunTimes(snapshot.taskName),
    nextExecution: snapshot.nextRunAt,
  };
}

function mapManualTask(definition: SystemTaskDefinition): SystemTaskContract {
  const commandDefinition = CommandManager.getDefinition(definition.taskName);

  return {
    id: definition.id,
    kind: "manual",
    name: definition.name,
    description: definition.description,
    taskName: definition.taskName,
    commandName: definition.commandName,
    category: definition.category,
    riskLevel: definition.riskLevel,
    canRunNow: true,
    requiresDiskAccess: commandDefinition.requiresDiskAccess,
    isExclusive: commandDefinition.isExclusive,
    isTypeExclusive: commandDefinition.isTypeExclusive,
    isLongRunning: commandDefinition.isLongRunning,
    intervalMinutes: null,
    enabled: null,
    active: isTaskActive(definition.taskName),
    ...getRunTimes(definition.taskName),
    nextExecution: null,
  };
}

export function listSystemTasks(): SystemTaskContract[] {
  const scheduled = getScheduledTaskSnapshots().map(mapScheduledTask);
  const manual = getVisibleSystemTaskDefinitions().filter((definition) => definition.kind === "manual").map(mapManualTask);

  return [...scheduled, ...manual].sort((left, right) => {
    if (left.kind !== right.kind) {
      return left.kind === "scheduled" ? -1 : 1;
    }

    const categoryCompare = left.category.localeCompare(right.category);
    if (categoryCompare !== 0) {
      return categoryCompare;
    }

    return left.name.localeCompare(right.name);
  });
}

export function getSystemTask(id: string): SystemTaskContract | null {
  const normalizedId = normalizeTaskId(id);
  return listSystemTasks().find((task) => task.id === normalizedId) ?? null;
}

export function runSystemTask(id: string): number {
  return runRegistrySystemTaskById(normalizeTaskId(id));
}

export function runCommandByName(commandName: string): number {
  return runRegistryCommandByName(commandName);
}

export function updateSystemTaskSchedule(id: string, updates: { enabled?: boolean; intervalMinutes?: number }): SystemTaskContract {
  const normalizedId = normalizeTaskId(id);
  const task = getSystemTask(normalizedId);

  if (!task) {
    throw new Error(`Unknown system task: ${id}`);
  }

  if (task.kind !== "scheduled") {
    throw new Error(`System task ${task.name} does not have editable schedule settings`);
  }

  if (normalizedId === "monitoring-cycle") {
    // Persist the interval first. Enabling monitoring starts the scheduler
    // immediately, so the first tick must already observe the complete PATCH
    // instead of briefly running with the previous interval.
    if (updates.intervalMinutes !== undefined) {
      updateScheduledTask("monitoring-cycle", {
        intervalMinutes: updates.intervalMinutes,
      });
    }
    if (updates.enabled !== undefined) {
      updateMonitoringConfig({
        enable_active_monitoring: updates.enabled,
      });
    }
  } else {
    updateScheduledTask(normalizedId as ScheduledTaskKey, {
      enabled: updates.enabled,
      intervalMinutes: updates.intervalMinutes,
    });
  }

  const updatedTask = getSystemTask(normalizedId);
  if (!updatedTask) {
    throw new Error(`Failed to reload updated system task: ${id}`);
  }

  return updatedTask;
}
