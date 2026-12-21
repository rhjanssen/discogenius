import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { superviseDownloadProcesses, terminateDownloadProcess } from "./download-child-process.js";

test("terminating a download worker also terminates its native downloader", async () => {
  const source = import.meta.url.endsWith(".ts");
  const moduleUrl = new URL(source ? "./download-child-process.ts" : "./download-child-process.js", import.meta.url).href;
  const worker = new Worker(`
    const { parentPort } = require('node:worker_threads');
    ${source ? "require('tsx/esm/api').register();" : ""}
    import(${JSON.stringify(moduleUrl)}).then(({ spawnDownloadProcess }) => {
      const child = spawnDownloadProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      child.once('spawn', () => parentPort.postMessage({ kind: 'testReady', pid: child.pid }));
    });
  `, { eval: true, workerData: { discogeniusDownloadWorker: true } });
  superviseDownloadProcesses(worker);
  let pid: number | undefined;
  try {
    while (true) {
      const [message] = await once(worker, "message");
      if (message.kind === "testReady") { pid = message.pid; break; }
    }
    assert.ok(pid);
    assert.doesNotThrow(() => process.kill(pid!, 0));
    await worker.terminate();
    let alive = true;
    for (let attempt = 0; attempt < 100 && alive; attempt++) {
      try {
        process.kill(pid, 0);
        // Linux retains an exited child's PID until waitpid reaps it. A zombie
        // cannot execute or retain an open provider/file descriptor.
        if (process.platform === "linux" && /\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"))) {
          alive = false;
        } else {
          await delay(20);
        }
      } catch { alive = false; }
    }
    assert.equal(alive, false, "a terminated worker must not leave a downloader alive");
  } finally {
    await worker.terminate();
    if (pid) { try { process.kill(pid, "SIGKILL"); } catch { /* already exited */ } }
  }
});

test("terminateDownloadProcess kills a detached child and its grandchild, escalating to SIGKILL", {
  skip: process.platform === "win32",
}, async () => {
  const grandchildScript = "setInterval(() => {}, 1000)";
  const parentScript = `
    const { spawn } = require('node:child_process');
    process.on('SIGTERM', () => {});
    const grandchild = spawn(process.execPath, ['-e', ${JSON.stringify(grandchildScript)}], { stdio: 'ignore' });
    grandchild.once('spawn', () => console.log(String(grandchild.pid)));
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ["-e", parentScript], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  let grandchildPid = 0;
  try {
    grandchildPid = await new Promise<number>((resolve, reject) => {
      let buf = "";
      child.stdout?.on("data", (chunk) => {
        buf += String(chunk);
        const parsed = Number.parseInt(buf.trim(), 10);
        if (parsed > 0) resolve(parsed);
      });
      child.once("error", reject);
      child.once("exit", () => reject(new Error("parent exited early")));
    });
    assert.doesNotThrow(() => process.kill(child.pid!, 0));
    assert.doesNotThrow(() => process.kill(grandchildPid, 0));

    terminateDownloadProcess(child, 100);

    const isDead = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        if (process.platform === "linux" && /\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"))) {
          return true;
        }
        return false;
      } catch {
        return true;
      }
    };
    let bothDead = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if (isDead(child.pid!) && isDead(grandchildPid)) {
        bothDead = true;
        break;
      }
      await delay(25);
    }
    assert.equal(bothDead, true, "both parent and grandchild must be terminated");
  } finally {
    try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch { /* already exited */ }
    try { if (grandchildPid) process.kill(grandchildPid, "SIGKILL"); } catch { /* already exited */ }
  }
});
