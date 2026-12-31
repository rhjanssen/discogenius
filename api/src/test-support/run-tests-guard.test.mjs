import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { collectTests, isLiveTestFile, readSummary, runTests } from "../../scripts/run-tests.mjs";

const apiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("reads the summary of Node 22 (TAP) and Node 24 (spec)", () => {
  assert.deepEqual(readSummary("ok 1 - passes\n1..1\n# tests 1\n# fail 0\n# skipped 0\n"), { tests: 1, fail: 0, skipped: 0 });
  assert.deepEqual(readSummary("\u2139 tests 2615\n\u2139 fail 1\n\u2139 skipped 6\n"), { tests: 2615, fail: 1, skipped: 6 });
  assert.equal(readSummary("ok 1 - passes\n"), null);
});

test("a run passes only when every file finishes without a failure", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "run-tests-"));
  const file = (name, body) => {
    const target = path.join(dir, name);
    fs.writeFileSync(target, `import test from "node:test";\n${body}`);
    return target;
  };
  const passes = file("passes.test.mjs", `test("passes", () => { process.stdout.write(Buffer.from([0xff, 0x0f, 0x01])); });`);
  const fails = file("fails.test.mjs", `test("fails", () => { throw new Error("boom"); });`);
  const stops = file("stops.test.mjs", `test("stops", () => { process.kill(process.pid, "SIGKILL"); });`);
  const run = async (...files) => {
    let text = "";
    const passed = await runTests(apiRoot, files, [], { concurrency: 2, write: (part) => { text += part; } });
    return { passed, end: text.slice(text.lastIndexOf(" files: ")) };
  };
  try {
    assert.equal((await run(passes)).passed, true);
    const { passed, end } = await run(passes, fails, stops);
    assert.equal(passed, false);
    assert.match(end, /^ files: 2 tests, 1 failed/);
    assert.match(end, /FAILED .*fails\.test\.mjs\n/);
    assert.match(end, /FAILED .*stops\.test\.mjs \(stopped before its summary, SIGKILL\)/);
    assert.doesNotMatch(end, /FAILED .*passes/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("temporary files of a test are gone when its file is done, also after a crash", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "run-tests-"));
  const log = path.join(dir, "log");
  const file = (name, end) => {
    const target = path.join(dir, name);
    fs.writeFileSync(target, `import test from "node:test"; import fs from "node:fs"; import os from "node:os"; import path from "node:path";
      test("t", () => { fs.appendFileSync(${JSON.stringify(log)}, fs.mkdtempSync(path.join(os.tmpdir(), "left-behind-")) + "\\n"); ${end} });`);
    return target;
  };
  try {
    await runTests(apiRoot, [file("ends.test.mjs", ""), file("stops.test.mjs", `process.kill(process.pid, "SIGKILL");`)], [], { write: () => {} });
    const folders = fs.readFileSync(log, "utf8").trim().split("\n");
    assert.equal(folders.length, 2);
    assert.deepEqual(folders.filter((folder) => fs.existsSync(folder)), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a file that measures time has the machine to itself", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "run-tests-"));
  const log = path.join(dir, "log");
  const file = (name, extra) => {
    const target = path.join(dir, name);
    fs.writeFileSync(target, `import test from "node:test"; import fs from "node:fs";
      const log = (word) => fs.appendFileSync(${JSON.stringify(log)}, word + " ");
      test("t", async () => { log("in:${name[0]}"); await new Promise((done) => setTimeout(done, 1500)); ${extra} log("out:${name[0]}"); });`);
    return target;
  };
  try {
    const files = [file("timed.test.mjs", "performance.now();"), file("a.test.mjs", ""), file("b.test.mjs", "")];
    assert.equal(await runTests(apiRoot, files, [], { concurrency: 3, write: () => {} }), true);
    const words = fs.readFileSync(log, "utf8").trim().split(" ");
    assert.deepEqual(words.slice(0, 2).sort(), ["in:a", "in:b"]);
    assert.deepEqual(words.slice(-2), ["in:t", "out:t"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("unit test collection excludes *.live.test.ts and test:live selects only *.live.test.ts", () => {
  const srcDir = path.join(apiRoot, "src");

  const unitFiles = collectTests(srcDir, apiRoot);
  const liveFiles = collectTests(srcDir, apiRoot, { liveOnly: true });

  assert.ok(unitFiles.length > 0, "expected unit test files");
  assert.equal(unitFiles.some((file) => isLiveTestFile(file)), false, "yarn ci must never run *.live.test.ts");

  assert.ok(liveFiles.length > 0, "expected at least one *.live.test.ts file");
  assert.ok(liveFiles.every((file) => file.endsWith(".live.test.ts")), "test:live must run only *.live.test.ts");
  assert.ok(liveFiles.includes("src/services/providers/providers.live.test.ts"));

  const pkg = JSON.parse(fs.readFileSync(path.join(apiRoot, "package.json"), "utf8"));
  assert.equal(pkg.scripts["test:live"], "node ./scripts/run-tests.mjs --live");
});
