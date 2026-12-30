// node --test .github/scripts/split_host_role.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { withHostParts } from "./split_host_role.mjs";

const TOOL = fileURLToPath(new URL("./split_host_role.mjs", import.meta.url));

// The shape of .github/scripts/tests-linux/layer2-tests/run-tests.sh in the
// source repository; `echo` stands for the suites.
const SOURCE = `#!/bin/bash
set -euo pipefail
RUNNER_ROLE="\${TEST_RUNNER_ROLE:-all}"
RUN_SQL=0
RUN_UNIT=0
RUN_HARNESS=0
RUN_EXTRA=0
case "\${RUNNER_ROLE}" in
  host)
    RUN_UNIT=1
    RUN_HARNESS=1
    ;;
  vps-sql)
    RUN_SQL=1
    ;;
  all)
    if [[ "\${TEST_SHARD_INDEX:-0}" == "0" ]]; then
      RUN_UNIT=1
      RUN_HARNESS=1
      RUN_SQL=1
    fi
    ;;
  *)
    exit 2
    ;;
esac
if [[ "\${RUN_UNIT}" == "1" ]]; then
  echo analyze
fi
if [[ "\${RUN_UNIT}" == "1" ]]; then
  echo unit
else
  echo "no unit" >&2
fi
if [[ "\${RUN_HARNESS}" == "1" ]]; then
  echo harness
fi
if [[ "\${RUN_EXTRA}" == "1" ]]; then
  echo extra
fi
if [[ "\${RUN_SQL}" == "1" ]]; then
  echo sql
fi
`;

function suites(script, env) {
  const result = spawnSync("bash", ["-c", script], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...env },
  });
  return { status: result.status, suites: result.stdout.trim().split("\n").filter(Boolean) };
}

test("the two parts together run every suite of the host role once", () => {
  const split = withHostParts(SOURCE);
  const unit = suites(split, { TEST_RUNNER_ROLE: "host", TEST_HOST_PART: "unit" });
  const harness = suites(split, { TEST_RUNNER_ROLE: "host", TEST_HOST_PART: "harness" });
  assert.deepEqual(unit, { status: 0, suites: ["analyze", "unit"] });
  assert.deepEqual(harness, { status: 0, suites: ["harness"] });
  assert.deepEqual(
    [...unit.suites, ...harness.suites],
    suites(SOURCE, { TEST_RUNNER_ROLE: "host" }).suites,
  );
});

test("a suite added to the host role runs in both parts, never in none", () => {
  const split = withHostParts(SOURCE.replace("    RUN_HARNESS=1\n    ;;", "    RUN_HARNESS=1\n    RUN_EXTRA=1\n    ;;"));
  for (const part of ["unit", "harness"]) {
    const run = suites(split, { TEST_RUNNER_ROLE: "host", TEST_HOST_PART: part });
    assert.ok(run.suites.includes("extra"), part);
  }
});

test("without a part, and in every other role, nothing changes", () => {
  const split = withHostParts(SOURCE);
  for (const role of ["host", "vps-sql", "all"]) {
    const before = suites(SOURCE, { TEST_RUNNER_ROLE: role });
    assert.deepEqual(suites(split, { TEST_RUNNER_ROLE: role }), before);
    assert.deepEqual(suites(split, { TEST_RUNNER_ROLE: role, TEST_HOST_PART: "" }), before);
    if (role !== "host") {
      assert.deepEqual(suites(split, { TEST_RUNNER_ROLE: role, TEST_HOST_PART: "unit" }), before);
    }
  }
  assert.equal(suites(split, { TEST_RUNNER_ROLE: "host", TEST_HOST_PART: "typo" }).status, 2);
});

test("a source with its own support stays as it is", () => {
  const split = withHostParts(SOURCE);
  assert.equal(withHostParts(split), split);
});

test("a source that looks different is an error", () => {
  assert.throws(() => withHostParts(SOURCE.replaceAll("RUNNER_ROLE}\" in", "ROLE}\" in")), /no `case/);
  assert.throws(() => withHostParts(SOURCE.replace("  host)", "  hosts)")), /RUN_UNIT=1/);
  assert.throws(
    () => withHostParts(SOURCE.replace("    RUN_HARNESS=1\n    ;;", "    RUN_WIDGETS=1\n    ;;")),
    /RUN_HARNESS=1/,
  );
  assert.throws(
    () => withHostParts(SOURCE.replace('if [[ "${RUN_HARNESS}" == "1" ]]', 'if [[ "${RUN_WIDGETS}" == "1" ]]')),
    /no suite depends on RUN_HARNESS/,
  );
});

test("the command rewrites the file in place and rejects unknown parts", () => {
  const dir = mkdtempSync(join(tmpdir(), "split-host-role-"));
  try {
    const path = join(dir, "run-tests.sh");
    writeFileSync(path, SOURCE);
    chmodSync(path, 0o755);
    const run = (part) =>
      spawnSync(process.execPath, [TOOL, path], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, TEST_HOST_PART: part },
      });
    assert.equal(run("").status, 1);
    assert.equal(run("both").status, 1);
    assert.equal(readFileSync(path, "utf8"), SOURCE);
    assert.equal(run("unit").status, 0);
    assert.equal(readFileSync(path, "utf8"), withHostParts(SOURCE));
    assert.equal(statSync(path).mode & 0o777, 0o755);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
