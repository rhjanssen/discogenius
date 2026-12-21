import { spawn, execFileSync, type SpawnOptions, type ChildProcess } from "node:child_process";
import { isMainThread, parentPort, workerData, type Worker } from "node:worker_threads";

type ChildMessage = { kind: "downloadChildStarted" | "downloadChildExited"; pid: number };

export interface TerminableProcess {
  pid?: number;
  exitCode?: number | null;
  signalCode?: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals): boolean;
  once?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export function createDownloadAbortError(message = "Download cancelled"): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

/**
 * Signal the entire process group of a detached downloader child (POSIX) or
 * its process tree (Windows), falling back to a direct signal when the child
 * is not a process-group leader (e.g., direct spawn or unit test fake).
 */
export function signalProcessTree(
  child: Pick<TerminableProcess, "pid" | "kill">,
  signal: NodeJS.Signals = "SIGTERM",
): void {
  const pid = child.pid;
  if (typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0) {
    if (process.platform === "win32") {
      try {
        execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        return;
      } catch {
        // Fall back to direct kill if taskkill fails (e.g., process already exited).
      }
    } else {
      try {
        process.kill(-pid, signal);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") {
          try {
            child.kill(signal);
          } catch {
            // already exited
          }
          return;
        }
      }
    }
  }
  try {
    child.kill(signal);
  } catch {
    // already exited
  }
}

/**
 * Terminate a downloader process tree with SIGTERM → SIGKILL escalation.
 * Returns a cleanup callback that cancels the escalation timer.
 */
export function terminateDownloadProcess(
  child: TerminableProcess,
  graceMs = 5_000,
): () => void {
  if (process.platform === "win32") {
    signalProcessTree(child, "SIGKILL");
    return () => {};
  }
  signalProcessTree(child, "SIGTERM");
  if (child.exitCode != null || child.signalCode != null) {
    return () => {};
  }
  const timer = setTimeout(() => {
    if (child.exitCode == null && child.signalCode == null) {
      signalProcessTree(child, "SIGKILL");
    }
  }, graceMs);
  timer.unref?.();
  const clear = () => clearTimeout(timer);
  child.once?.("close", clear);
  child.once?.("error", clear);
  return clear;
}

/** Native downloaders outlive worker.terminate(); their owner must retire them. */
export const spawnDownloadProcess: typeof spawn = ((...args: Parameters<typeof spawn>) => {
  const [command, argvOrOptions, trailingOptions] = args;
  const argv = Array.isArray(argvOrOptions) ? argvOrOptions : [];
  const options = (Array.isArray(argvOrOptions) ? trailingOptions : argvOrOptions) as SpawnOptions | undefined;
  const supervised = !isMainThread && workerData?.discogeniusDownloadWorker === true;
  const child = spawn(command, argv, {
    ...options,
    ...(supervised && process.platform !== "win32" ? { detached: true } : {}),
  });
  if (supervised && child.pid) {
    const pid = child.pid;
    parentPort!.postMessage({ kind: "downloadChildStarted", pid } satisfies ChildMessage);
    child.once("close", () => {
      parentPort!.postMessage({ kind: "downloadChildExited", pid } satisfies ChildMessage);
    });
  }
  return child;
}) as typeof spawn;

export function superviseDownloadProcesses(worker: Worker): void {
  const children = new Set<number>();
  worker.on("message", (message: ChildMessage) => {
    if (!Number.isSafeInteger(message.pid) || message.pid <= 0) return;
    if (message.kind === "downloadChildStarted") children.add(message.pid);
    if (message.kind === "downloadChildExited") children.delete(message.pid);
  });
  // Register before the recovery listener, so native processes are stopped
  // before failed attempts can be claimed by a replacement worker.
  worker.once("exit", () => {
    for (const pid of children) {
      try {
        if (process.platform === "win32") {
          execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        } else {
          process.kill(-pid, "SIGKILL");
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
          console.warn(`[DOWNLOAD-PROCESSOR] Could not retire downloader ${pid}:`, error);
        }
      }
    }
    children.clear();
  });
}
