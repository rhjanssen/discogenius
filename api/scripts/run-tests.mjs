import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, statSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";

export function isLiveTestFile(name) {
  const normalized = String(name || "").replace(/\\/g, "/");
  return normalized.endsWith(".live.test.ts") || normalized.endsWith(".live.test.mjs");
}

export function collectTests(dir, root, { liveOnly = false } = {}) {
  const entries = readdirSync(dir).sort((left, right) => left.localeCompare(right));
  const files = [];
  for (const entry of entries) {
    const fullPath = join(dir, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      files.push(...collectTests(fullPath, root, { liveOnly }));
    } else if (liveOnly) {
      if (entry.endsWith(".live.test.ts")) {
        files.push(relative(root, fullPath).replace(/\\/g, "/"));
      }
    } else if ((entry.endsWith(".test.ts") || entry.endsWith(".test.mjs")) && !isLiveTestFile(entry)) {
      files.push(relative(root, fullPath).replace(/\\/g, "/"));
    }
  }
  return files;
}

/**
 * Each file runs in a Node process of its own, that runs its tests without
 * another child. Between a runner and its child, Node sends results as cloned
 * objects over stdout, and output of the app could damage those: whole files
 * failed at random with "Unable to deserialize cloned data".
 */
function runFile(root, file, runnerArgs) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--test", "--experimental-test-isolation=none", ...runnerArgs, file],
      {
        cwd: root,
        stdio: ["ignore", "pipe", "pipe"],
        // Never the developer's ./config, and never the database of another file.
        env: {
          ...process.env,
          DISCOGENIUS_LRCLIB_URL: "",
          DISCOGENIUS_CONFIG_DIR: process.env.DISCOGENIUS_CONFIG_DIR?.trim() || mkdtempSync(join(tmpdir(), "discogenius-test-config-")),
        },
      },
    );
    const output = [];
    child.stdout.on("data", (chunk) => output.push(chunk));
    child.stderr.on("data", (chunk) => output.push(chunk));
    child.once("error", reject);
    child.once("close", (status, signal) => resolve({ status, signal, output: Buffer.concat(output).toString("utf8") }));
  });
}

/** Counts from the summary of Node's reporter, or null when the file stopped before it. */
export function readSummary(output) {
  const count = (name) => {
    const values = [...output.matchAll(new RegExp(`^(?:#|\\u2139) ${name} (\\d+)\\s*$`, "gm"))];
    return values.length > 0 ? Number(values.at(-1)[1]) : null;
  };
  const [tests, fail, skipped] = [count("tests"), count("fail"), count("skipped")];
  return tests === null || fail === null ? null : { tests, fail, skipped: skipped ?? 0 };
}

/** Returns true when every file finished without a failure. */
export async function runTests(root, files, runnerArgs, { concurrency = 1, write = (text) => process.stdout.write(text) } = {}) {
  const total = { tests: 0, fail: 0, skipped: 0 };
  const failed = [];
  const waiting = [...files];
  const work = async () => {
    for (let file = waiting.shift(); file; file = waiting.shift()) {
      const { status, signal, output } = await runFile(root, file, runnerArgs);
      write(`# ${file}\n${output}\n`);
      const summary = readSummary(output);
      for (const key of Object.keys(total)) total[key] += summary?.[key] ?? 0;
      if (!summary) failed.push(`${file} (stopped before its summary, ${signal ?? `status ${status}`})`);
      else if (status !== 0 || summary.fail > 0) failed.push(file);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, work));
  write(`\n[api tests] ${files.length} files: ${total.tests} tests, ${total.fail} failed, ${total.skipped} skipped\n`);
  for (const file of failed) write(`[api tests] FAILED ${file}\n`);
  return failed.length === 0;
}

async function main() {
  const root = process.cwd();

  const args = process.argv.slice(2).filter((arg) => arg !== "--live");
  const liveOnly = args.length < process.argv.length - 2;
  const isTestFile = (arg) => /\.test\.(?:ts|mjs)$/.test(arg);
  const named = args.filter(isTestFile).map((file) => file.replace(/\\/g, "/"));
  const files = named.length > 0
    ? named.filter((file) => !liveOnly || file.endsWith(".live.test.ts"))
    : collectTests(join(root, "src"), root, { liveOnly });
  if (files.length === 0) {
    console.error(liveOnly ? "No live API test files (*.live.test.ts) found." : "No API test files found.");
    process.exitCode = 1;
    return;
  }
  const concurrencyFlag = args.find((arg) => arg.startsWith("--test-concurrency="));
  const passed = await runTests(root, files, args.filter((arg) => !isTestFile(arg) && arg !== concurrencyFlag), {
    concurrency: Math.max(1, Math.floor(Number(concurrencyFlag?.split("=")[1])) || Math.min(4, availableParallelism())),
  });
  if (!passed) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
