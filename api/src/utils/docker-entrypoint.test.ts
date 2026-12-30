import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");
const DOCKERFILE_PATH = path.join(REPO_ROOT, "Dockerfile");
const ENTRYPOINT_PATH = path.join(REPO_ROOT, "docker", "entrypoint.sh");

function toPosixPath(p: string): string {
  return p.replace(/\\/g, "/");
}

function findBash(): string | null {
  if (process.platform !== "win32") {
    const check = spawnSync("bash", ["-c", "echo ok"], { encoding: "utf8" });
    return check.status === 0 ? "bash" : null;
  }

  const candidates = [
    process.env.GIT_BASH_PATH,
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
  ].filter((c): c is string => Boolean(c));

  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const check = spawnSync(candidate, ["-c", "echo ok"], { encoding: "utf8" });
    if (check.status === 0) return candidate;
  }

  return null;
}

const BASH_BIN = findBash();

function writeExecutable(dir: string, name: string, body: string): string {
  const filePath = path.join(dir, name);
  writeFileSync(filePath, `#!/usr/bin/env bash\n${body}\n`, { encoding: "utf8", mode: 0o755 });
  if (process.platform !== "win32") {
    chmodSync(filePath, 0o755);
  }
  return filePath;
}

function createFixture(prefix: string) {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  const binDir = path.join(root, "bin");
  const homeDir = path.join(root, "home-node");
  const passwdFile = path.join(root, "passwd");
  const groupFile = path.join(root, "group");
  const logFile = path.join(root, "calls.log");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(
    passwdFile,
    [
      "root:x:0:0:root:/root:/bin/bash",
      "node:x:1000:1000::/home/node:/bin/bash",
      "nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    groupFile,
    [
      "root:x:0:",
      "node:x:1000:",
      "nogroup:x:65534:",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(logFile, "", "utf8");

  return {
    root,
    binDir,
    homeDir,
    passwdFile,
    groupFile,
    logFile,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function stripShellComments(src: string): string {
  return src
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
}

function runBash(
  bashBin: string,
  script: string,
  env: Record<string, string | undefined>,
  binDir?: string,
) {
  const mergedEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete mergedEnv[k];
    else mergedEnv[k] = v;
  }
  const pathPrefix = binDir
    ? `if command -v cygpath >/dev/null 2>&1; then export PATH="$(cygpath -u "${toPosixPath(binDir)}"):$PATH"; else export PATH="${toPosixPath(binDir)}:$PATH"; fi\n`
    : "";
  return spawnSync(bashBin, ["-c", `${pathPrefix}${script}`], {
    encoding: "utf8",
    env: mergedEnv,
  });
}

function readLogLines(logFile: string): string[] {
  return readFileSync(logFile, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

test("Dockerfile creates node user without sparse lastlog/faillog initialization", () => {
  const dockerfile = readFileSync(DOCKERFILE_PATH, "utf8");
  assert.match(dockerfile, /useradd\s+--no-log-init\s+--uid\s+1000\s+--gid\s+node\s+--shell\s+\/bin\/bash\s+--no-create-home\s+--home-dir\s+\/home\/node\s+node/);
  assert.match(dockerfile, /mkdir\s+-p\s+\/home\/node\s*(?:\\\s*)?&&\s+chown\s+node:node\s+\/home\/node/);
});

test("entrypoint avoids usermod/groupmod and preserves gosu handoff", () => {
  const entrypoint = readFileSync(ENTRYPOINT_PATH, "utf8");
  const codeOnly = stripShellComments(entrypoint);
  assert.doesNotMatch(codeOnly, /\b(?:usermod|groupmod)\b/);
  assert.match(codeOnly, /exec\s+gosu\s+"\$TARGET_USER:\$TARGET_GROUP"\s+"\$@"/);
  assert.ok(!entrypoint.includes("\r\n"), "docker/entrypoint.sh must use LF line endings");
});

test("configure_ids rewrites passwd/group to 568:568 in <100ms without usermod/groupmod", (t) => {
  if (!BASH_BIN) {
    t.skip("bash not available");
    return;
  }

  const fx = createFixture("dg-entrypoint-ids-");
  try {
    writeExecutable(fx.binDir, "usermod", `echo "usermod $*" >> "${toPosixPath(fx.logFile)}"; exit 99`);
    writeExecutable(fx.binDir, "groupmod", `echo "groupmod $*" >> "${toPosixPath(fx.logFile)}"; exit 99`);
    writeExecutable(fx.binDir, "chown", `echo "chown $*" >> "${toPosixPath(fx.logFile)}"`);

    const startOuter = performance.now();
    const res = runBash(
      BASH_BIN,
      `
set -euo pipefail
source "${toPosixPath(ENTRYPOINT_PATH)}"
start="\${EPOCHREALTIME:-}"
configure_ids
end="\${EPOCHREALTIME:-}"
printf 'ELAPSED=%s:%s\n' "$start" "$end"
`,
      {
        PUID: "568",
        PGID: "568",
        PASSWD_FILE: toPosixPath(fx.passwdFile),
        GROUP_FILE: toPosixPath(fx.groupFile),
        HOME_DIR: toPosixPath(fx.homeDir),
      },
      fx.binDir,
    );
    const outerMs = performance.now() - startOuter;

    assert.equal(res.status, 0, `expected exit 0, got ${res.status}\nstderr: ${res.stderr}\nstdout: ${res.stdout}`);

    const match = /ELAPSED=([0-9.]+):([0-9.]+)/.exec(res.stdout);
    assert.ok(match && match[1] && match[2], `expected EPOCHREALTIME timing output, got: ${res.stdout} (outer=${outerMs.toFixed(1)}ms)`);
    const innerMs = (Number(match[2]) - Number(match[1])) * 1000;
    // MSYS fork overhead on Windows adds ~30-50ms per subprocess; enforce strict
    // <100ms budget on POSIX/Linux (where it runs in ~5-15ms).
    const maxMs = process.platform === "win32" ? 1000 : 100;
    assert.ok(innerMs < maxMs, `configure_ids took ${innerMs.toFixed(2)}ms (expected < ${maxMs}ms)`);

    const passwd = readFileSync(fx.passwdFile, "utf8");
    const group = readFileSync(fx.groupFile, "utf8");
    assert.equal(
      passwd,
      [
        "root:x:0:0:root:/root:/bin/bash",
        "node:x:568:568::/home/node:/bin/bash",
        "nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin",
        "",
      ].join("\n"),
    );
    assert.equal(
      group,
      [
        "root:x:0:",
        "node:x:568:",
        "nogroup:x:65534:",
        "",
      ].join("\n"),
    );

    if (process.platform !== "win32") {
      assert.equal(statSync(fx.passwdFile).mode & 0o777, 0o644);
      assert.equal(statSync(fx.groupFile).mode & 0o777, 0o644);
    }

    const calls = readLogLines(fx.logFile);
    assert.ok(!calls.some((line) => line.startsWith("usermod") || line.startsWith("groupmod")), `must not call usermod/groupmod: ${calls.join(", ")}`);
    assert.deepEqual(calls, [`chown 568:568 ${toPosixPath(fx.homeDir)}`]);
  } finally {
    fx.cleanup();
  }
});

test("configure_ids is a no-op when UID/GID already match", (t) => {
  if (!BASH_BIN) {
    t.skip("bash not available");
    return;
  }

  const fx = createFixture("dg-entrypoint-noop-");
  try {
    writeExecutable(fx.binDir, "usermod", `echo "usermod $*" >> "${toPosixPath(fx.logFile)}"; exit 99`);
    writeExecutable(fx.binDir, "groupmod", `echo "groupmod $*" >> "${toPosixPath(fx.logFile)}"; exit 99`);
    writeExecutable(fx.binDir, "chown", `echo "chown $*" >> "${toPosixPath(fx.logFile)}"`);

    const passwdBefore = statSync(fx.passwdFile);
    const groupBefore = statSync(fx.groupFile);

    const res = runBash(
      BASH_BIN,
      `set -euo pipefail; source "${toPosixPath(ENTRYPOINT_PATH)}"; configure_ids`,
      {
        PUID: "1000",
        PGID: "1000",
        PASSWD_FILE: toPosixPath(fx.passwdFile),
        GROUP_FILE: toPosixPath(fx.groupFile),
        HOME_DIR: toPosixPath(fx.homeDir),
      },
      fx.binDir,
    );

    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(readLogLines(fx.logFile), []);
    if (process.platform !== "win32") {
      assert.equal(statSync(fx.passwdFile).ino, passwdBefore.ino);
      assert.equal(statSync(fx.groupFile).ino, groupBefore.ino);
    }
    assert.equal(statSync(fx.passwdFile).mtimeMs, passwdBefore.mtimeMs);
    assert.equal(statSync(fx.groupFile).mtimeMs, groupBefore.mtimeMs);
  } finally {
    fx.cleanup();
  }
});

test("configure_ids supports updating only PUID or only PGID", (t) => {
  if (!BASH_BIN) {
    t.skip("bash not available");
    return;
  }

  const fx = createFixture("dg-entrypoint-partial-");
  try {
    writeExecutable(fx.binDir, "chown", `echo "chown $*" >> "${toPosixPath(fx.logFile)}"`);

    let res = runBash(
      BASH_BIN,
      `set -euo pipefail; source "${toPosixPath(ENTRYPOINT_PATH)}"; configure_ids`,
      {
        PUID: "568",
        PGID: undefined,
        PASSWD_FILE: toPosixPath(fx.passwdFile),
        GROUP_FILE: toPosixPath(fx.groupFile),
        HOME_DIR: toPosixPath(fx.homeDir),
      },
      fx.binDir,
    );
    assert.equal(res.status, 0, res.stderr);
    assert.match(readFileSync(fx.passwdFile, "utf8"), /^node:x:568:1000:/m);
    assert.match(readFileSync(fx.groupFile, "utf8"), /^node:x:1000:/m);

    res = runBash(
      BASH_BIN,
      `set -euo pipefail; source "${toPosixPath(ENTRYPOINT_PATH)}"; configure_ids`,
      {
        PUID: undefined,
        PGID: "569",
        PASSWD_FILE: toPosixPath(fx.passwdFile),
        GROUP_FILE: toPosixPath(fx.groupFile),
        HOME_DIR: toPosixPath(fx.homeDir),
      },
      fx.binDir,
    );
    assert.equal(res.status, 0, res.stderr);
    assert.match(readFileSync(fx.passwdFile, "utf8"), /^node:x:568:569:/m);
    assert.match(readFileSync(fx.groupFile, "utf8"), /^node:x:569:/m);
    assert.deepEqual(readLogLines(fx.logFile), [
      `chown 568:1000 ${toPosixPath(fx.homeDir)}`,
      `chown 568:569 ${toPosixPath(fx.homeDir)}`,
    ]);
  } finally {
    fx.cleanup();
  }
});

test("configure_ids rejects non-numeric PUID/PGID without modifying files", (t) => {
  if (!BASH_BIN) {
    t.skip("bash not available");
    return;
  }

  const fx = createFixture("dg-entrypoint-invalid-");
  try {
    const passwdBefore = readFileSync(fx.passwdFile, "utf8");
    const groupBefore = readFileSync(fx.groupFile, "utf8");

    for (const [envKey, badValue] of [
      ["PUID", "abc"],
      ["PUID", "-1"],
      ["PUID", "568:568"],
      ["PGID", "568 foo"],
      ["PGID", "node"],
    ] as const) {
      const res = runBash(
        BASH_BIN,
        `set -euo pipefail; source "${toPosixPath(ENTRYPOINT_PATH)}"; configure_ids`,
        {
          PUID: undefined,
          PGID: undefined,
          [envKey]: badValue,
          PASSWD_FILE: toPosixPath(fx.passwdFile),
          GROUP_FILE: toPosixPath(fx.groupFile),
          HOME_DIR: toPosixPath(fx.homeDir),
        },
      );
      assert.notEqual(res.status, 0, `expected ${envKey}=${badValue} to fail`);
      assert.match(res.stderr, new RegExp(envKey));
      assert.equal(readFileSync(fx.passwdFile, "utf8"), passwdBefore);
      assert.equal(readFileSync(fx.groupFile, "utf8"), groupBefore);
    }
  } finally {
    fx.cleanup();
  }
});

test("normalize_tree recurses iff pre-chown owner differed AND shallow chown succeeded", (t) => {
  if (!BASH_BIN) {
    t.skip("bash not available");
    return;
  }

  const fx = createFixture("dg-entrypoint-normalize-");
  try {
    const targetDir = path.join(fx.root, "library");
    mkdirSync(targetDir, { recursive: true });
    const targetPosix = toPosixPath(targetDir);
    const logPosix = toPosixPath(fx.logFile);

    writeExecutable(fx.binDir, "stat", `echo "\${MOCK_STAT_OWNER:-1000:1000}"`);
    writeExecutable(
      fx.binDir,
      "chown",
      `
echo "chown $*" >> "${logPosix}"
if [[ "\${MOCK_SHALLOW_CHOWN_FAIL:-0}" == "1" && "$1" != "-R" ]]; then
  exit 1
fi
`,
    );
    writeExecutable(fx.binDir, "chmod", `echo "chmod $*" >> "${logPosix}"`);

    // Case 1: owner already matches -> no recursive chown or chmod
    writeFileSync(fx.logFile, "", "utf8");
    let res = runBash(
      BASH_BIN,
      `set -euo pipefail; source "${toPosixPath(ENTRYPOINT_PATH)}"; normalize_tree "${targetPosix}" 568 568`,
      { MOCK_STAT_OWNER: "568:568", MOCK_SHALLOW_CHOWN_FAIL: "0" },
      fx.binDir,
    );
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(readLogLines(fx.logFile), [
      `chown 568:568 ${targetPosix}`,
      `chmod u+rwX,g+rwX ${targetPosix}`,
    ]);

    // Case 2: owner differs and shallow chown succeeds -> shallow chown then recursive chown + chmod
    writeFileSync(fx.logFile, "", "utf8");
    res = runBash(
      BASH_BIN,
      `set -euo pipefail; source "${toPosixPath(ENTRYPOINT_PATH)}"; normalize_tree "${targetPosix}" 568 568`,
      { MOCK_STAT_OWNER: "1000:1000", MOCK_SHALLOW_CHOWN_FAIL: "0" },
      fx.binDir,
    );
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(readLogLines(fx.logFile), [
      `chown 568:568 ${targetPosix}`,
      `chmod u+rwX,g+rwX ${targetPosix}`,
      `chown -R 568:568 ${targetPosix}`,
      `chmod -R u+rwX,g+rwX ${targetPosix}`,
    ]);

    // Case 3: owner differs and shallow chown fails (e.g. root-squash/ACL) -> warn and DO NOT recurse
    writeFileSync(fx.logFile, "", "utf8");
    res = runBash(
      BASH_BIN,
      `set -euo pipefail; source "${toPosixPath(ENTRYPOINT_PATH)}"; normalize_tree "${targetPosix}" 568 568`,
      { MOCK_STAT_OWNER: "0:0", MOCK_SHALLOW_CHOWN_FAIL: "1" },
      fx.binDir,
    );
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /skipping recursive normalization/i);
    assert.deepEqual(readLogLines(fx.logFile), [
      `chown 568:568 ${targetPosix}`,
    ]);
  } finally {
    fx.cleanup();
  }
});

test("a new container does not walk through a music folder that already has the right owner", (t) => {
  if (!BASH_BIN) {
    t.skip("bash not available");
    return;
  }

  const fx = createFixture("dg-entrypoint-library-");
  try {
    const library = path.join(fx.root, "library");
    for (const name of ["stereo-music", "spatial-music", "someone-elses"]) mkdirSync(path.join(library, name), { recursive: true });
    const libraryPosix = toPosixPath(library);
    const logPosix = toPosixPath(fx.logFile);
    writeExecutable(fx.binDir, "stat", `case "\${@: -1}" in */stereo-music) echo 568:568 ;; */library) echo "$LIBRARY_OWNER" ;; *) echo 0:0 ;; esac`);
    for (const command of ["chown", "chmod"]) writeExecutable(fx.binDir, command, `echo "${command} $*" >> "${logPosix}"`);

    const walked = (libraryOwner: string) => {
      writeFileSync(fx.logFile, "", "utf8");
      const res = runBash(
        BASH_BIN!,
        `set -euo pipefail; source "${toPosixPath(ENTRYPOINT_PATH)}"; normalize_library "${libraryPosix}" 568 568`,
        { LIBRARY_OWNER: libraryOwner },
        fx.binDir,
      );
      assert.equal(res.status, 0, res.stderr);
      return readLogLines(fx.logFile)
        .filter((line) => line.startsWith("chown -R "))
        .map((line) => path.posix.basename(line));
    };
    assert.deepEqual(walked("0:0"), ["someone-elses", "spatial-music"]);
    assert.deepEqual(walked("568:568"), ["spatial-music"]);
  } finally {
    fx.cleanup();
  }
});

test("prepare_writable_dirs invokes normalize_tree before any shallow chown on managed roots", () => {
  const entrypoint = readFileSync(ENTRYPOINT_PATH, "utf8");
  const fnMatch = /prepare_writable_dirs\(\)\s*\{([\s\S]*?)\n\}/.exec(entrypoint);
  assert.ok(fnMatch && fnMatch[1], "prepare_writable_dirs function not found");
  const body = stripShellComments(fnMatch[1]);

  const firstNormalizeIdx = body.indexOf("normalize_tree ");
  const firstChownIdx = body.indexOf("chown ");
  assert.ok(firstNormalizeIdx >= 0, "prepare_writable_dirs must call normalize_tree");
  assert.ok(
    firstChownIdx === -1 || firstNormalizeIdx < firstChownIdx,
    "prepare_writable_dirs must not shallow-chown managed roots before normalize_tree inspects them",
  );
});
