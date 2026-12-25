import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SystemTaskContract } from "@contracts/system-task";

const system = vi.hoisted(() => ({ runTask: vi.fn(async () => undefined), updateTask: vi.fn(async () => undefined), setPaused: vi.fn(), isPaused: false }));

const task = (overrides: Partial<SystemTaskContract>): SystemTaskContract => ({
  id: "housekeeping",
  kind: "scheduled",
  name: "Housekeeping",
  description: "Clean up",
  taskName: "Housekeeping",
  commandName: "Housekeeping",
  category: "maintenance",
  riskLevel: "low",
  canRunNow: true,
  requiresDiskAccess: false,
  isExclusive: false,
  isTypeExclusive: true,
  isLongRunning: true,
  intervalMinutes: 180,
  enabled: true,
  active: false,
  lastQueuedTime: null,
  lastExecution: null,
  lastExecutionStatus: null,
  lastSuccessTime: null,
  lastFailureTime: null,
  lastStartTime: null,
  nextExecution: null,
  ...overrides,
});

vi.mock("@/hooks/useSystemTasks", () => ({
  useSystemTasks: () => ({
    scheduledTasks: [task({}), task({ id: "backup", name: "Backup", intervalMinutes: 10_080, enabled: false, active: true })],
    manualTasks: [task({ id: "config-prune", name: "Prune", kind: "manual", intervalMinutes: null, enabled: null })],
    isLoading: false,
    errorMessage: null,
    isRunningTaskId: null,
    ...system,
  }),
}));
vi.mock("@/pages/activity/CommandList", () => ({
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import TasksPage from "./TasksPage";

beforeEach(() => {
  vi.clearAllMocks();
  system.isPaused = false;
  render(<TasksPage />);
});
afterEach(cleanup);

describe("TasksPage", () => {
  it("shows how often each scheduled task runs and whether it is off", () => {
    expect(screen.getByText("Every 3 hours · Next run not planned")).toBeTruthy();
    expect(screen.getByText("Weekly · Off")).toBeTruthy();
  });

  it("runs a task on request, but not one that is already running", () => {
    fireEvent.click(screen.getByRole("button", { name: "Run Prune now" }));
    expect(system.runTask).toHaveBeenCalledWith("config-prune");
    expect(screen.getByRole("button", { name: "Run Backup now" })).toHaveProperty("disabled", true);
  });

  it("switches a schedule on and off; on-demand tasks have no switch", () => {
    fireEvent.click(screen.getByRole("switch", { name: "Run Housekeeping on schedule" }));
    expect(system.updateTask).toHaveBeenCalledWith("housekeeping", { enabled: false });
    expect(screen.getAllByRole("switch")).toHaveLength(2);
  });

  it("pauses all tasks, says so, and resumes them", () => {
    fireEvent.click(screen.getByRole("button", { name: "Pause tasks" }));
    expect(system.setPaused).toHaveBeenLastCalledWith(true);
    cleanup();
    system.isPaused = true;
    render(<TasksPage />);
    expect(screen.getByText("Tasks are paused")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Pause tasks" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Resume tasks" }));
    expect(system.setPaused).toHaveBeenLastCalledWith(false);
  });
});
