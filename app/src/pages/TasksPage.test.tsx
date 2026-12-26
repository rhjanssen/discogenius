import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SystemTaskContract } from "@contracts/system-task";

const system = vi.hoisted(() => ({
  runTask: vi.fn(async () => undefined),
  updateTask: vi.fn(async () => undefined),
  refetch: vi.fn(async () => undefined),
  setPaused: vi.fn(),
  isPaused: false,
  isLoading: false,
  errorMessage: null as string | null,
  scheduledTasks: [] as SystemTaskContract[],
  manualTasks: [] as SystemTaskContract[],
}));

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
  system.isLoading = false;
  system.errorMessage = null;
  system.scheduledTasks = [
    task({}),
    task({ id: "backup", name: "Backup", intervalMinutes: 10_080, enabled: false, active: true }),
    task({ id: "check-upgrades", name: "Check upgrades", description: "Old ambiguous description" }),
    task({ id: "root-scan", name: "Scan folders", description: "Old scan description" }),
  ];
  system.manualTasks = [task({ id: "config-prune", name: "Prune", kind: "manual", intervalMinutes: null, enabled: null })];
  render(<TasksPage />);
});
afterEach(cleanup);

describe("TasksPage", () => {
  it("shows how often each scheduled task runs and whether it is off", () => {
    expect(screen.getAllByText("Every 3 hours · Next run not planned").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("Weekly · Off")).toBeTruthy();
  });

  it("clearly distinguishes Check upgrades from Scan folders", () => {
    expect(screen.getByText(/Acquires higher-quality media from connected services/)).toBeTruthy();
    expect(screen.getByText(/Reconciles library folders with tracked media files and sidecars.*Does not rewrite embedded tags or download quality upgrades/)).toBeTruthy();
    expect(screen.queryByText("Old ambiguous description")).toBeNull();
    expect(screen.queryByText("Old scan description")).toBeNull();
  });

  it("runs a task on request, but not one that is already running", () => {
    fireEvent.click(screen.getByRole("button", { name: "Run Prune now" }));
    expect(system.runTask).toHaveBeenCalledWith("config-prune");
    expect(screen.getByRole("button", { name: "Run Backup now" })).toHaveProperty("disabled", true);
  });

  it("switches a schedule on and off; on-demand tasks have no switch", () => {
    fireEvent.click(screen.getByRole("switch", { name: "Run Housekeeping on schedule" }));
    expect(system.updateTask).toHaveBeenCalledWith("housekeeping", { enabled: false });
    expect(screen.getAllByRole("switch")).toHaveLength(4);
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

  it("renders loading, error, and empty states cleanly", () => {
    cleanup();
    system.isLoading = true;
    render(<TasksPage />);
    expect(screen.getByText("Loading tasks…")).toBeTruthy();

    cleanup();
    system.isLoading = false;
    system.scheduledTasks = [];
    system.manualTasks = [];
    system.errorMessage = "Backend unreachable";
    render(<TasksPage />);
    expect(screen.getByText("Tasks unavailable")).toBeTruthy();
    expect(screen.getByText("Backend unreachable")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(system.refetch).toHaveBeenCalledOnce();

    cleanup();
    system.errorMessage = null;
    render(<TasksPage />);
    expect(screen.getByText("No tasks available")).toBeTruthy();

    cleanup();
    system.scheduledTasks = [task({})];
    system.manualTasks = [];
    render(<TasksPage />);
    expect(screen.getByText("No tasks in this group.")).toBeTruthy();
  });
});
