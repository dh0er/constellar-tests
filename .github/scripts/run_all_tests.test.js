// Tests of run_all_tests.js against a fake GitHub API:
//   node --test .github/scripts/run_all_tests.test.js
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { runAllTests, ownsRun, backoffMs, WORKFLOW_FILES } = require("./run_all_tests.js");

const TITLES = {
  "tests-ios.yml": "iOS",
  "tests-macos.yml": "macOS",
  "tests-android.yml": "Android",
  "tests-linux.yml": "Linux",
  "tests-windows.yml": "Windows",
  "tests-web.yml": "Web",
};
// Every dispatch from every parent lands on the same commit of this repo.
const SAME_HEAD_SHA = "c2a848efabec04503556f9b1910b109514e31f2b";

// Mirror of the platform workflows' `run-name` expression (checked against
// the workflow files below).
function runName(workflowFile, inputs) {
  const source = inputs.source_sha || "no source_sha";
  const pr = inputs.source_pr ? ` · PR ${inputs.source_pr}` : "";
  const dispatch = inputs.dispatch_id ? ` · [${inputs.dispatch_id}]` : "";
  return `${TITLES[workflowFile]} · ${source}${pr}${dispatch}`;
}

// titleAfterLooks: GitHub shows a new run's `run-name` only after a few
// seconds; until then display_title is the bare workflow name.
function fakeGitHub({ returnRunIds = true, conclusionFor = () => "success", titleAfterLooks = 0 } = {}) {
  let nextId = 1000;
  const runs = [];
  const strip = ({ inputs, polls, workflow_file, full_title, ...rest }) => ({ ...rest });
  // A run completes on the second look at it.
  const observe = (run) => {
    run.polls += 1;
    if (run.polls >= titleAfterLooks) run.display_title = run.full_title;
    if (run.polls >= 2 && run.status !== "completed") {
      run.status = "completed";
      run.conclusion = conclusionFor(run);
    }
    return strip(run);
  };
  const github = {
    runs,
    calls: { list: 0, get: 0 },
    rest: {
      actions: {
        async createWorkflowDispatch(params) {
          assert.equal(params.return_run_details, true);
          assert.doesNotMatch(params.ref, /^[0-9a-f]{40}$/, "dispatch needs a branch or tag");
          const run = {
            id: nextId++,
            workflow_file: params.workflow_id,
            inputs: params.inputs,
            display_title: titleAfterLooks > 0
              ? TITLES[params.workflow_id]
              : runName(params.workflow_id, params.inputs),
            full_title: runName(params.workflow_id, params.inputs),
            head_sha: SAME_HEAD_SHA,
            html_url: "",
            status: "queued",
            conclusion: null,
            polls: 0,
          };
          run.html_url = `https://github.com/o/r/actions/runs/${run.id}`;
          runs.push(run);
          return returnRunIds
            ? { status: 200, data: { workflow_run_id: run.id, html_url: run.html_url } }
            : { status: 204, data: "" };
        },
        async listWorkflowRuns(params) {
          assert.match(params.created, /^>=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
          // Newest first, like the API.
          const workflowRuns = runs
            .filter((run) => run.workflow_file === params.workflow_id)
            .slice()
            .reverse()
            .map(strip);
          return { data: { workflow_runs: workflowRuns } };
        },
        async listWorkflowRunsForRepo(params) {
          assert.match(params.created, /^>=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
          assert.equal(params.event, "workflow_dispatch");
          github.calls.list += 1;
          return { data: { workflow_runs: runs.slice().reverse().map(observe) } };
        },
        async getWorkflowRun({ run_id }) {
          github.calls.get += 1;
          return { data: observe(runs.find((r) => r.id === run_id)) };
        },
      },
    },
  };
  return github;
}

function fakeCore() {
  const outputs = {};
  const messages = [];
  const summary = {
    addHeading() { return summary; },
    addRaw() { return summary; },
    addTable() { return summary; },
    async write() { return summary; },
  };
  return {
    outputs,
    messages,
    summary,
    info: (m) => messages.push(m),
    warning: (m) => messages.push(`warning: ${m}`),
    error: (m) => messages.push(`error: ${m}`),
    setOutput: (k, v) => { outputs[k] = v; },
  };
}

async function parent(github, { runId, sha, pr = "", sourceRef = "", sleep, now }) {
  const core = fakeCore();
  const files = {};
  const states = await runAllTests({
    github,
    context: { repo: { owner: "o", repo: "r" }, ref: "refs/heads/main", sha: SAME_HEAD_SHA },
    core,
    env: {
      INPUT_REF: "",
      INPUT_SOURCE_REF: sourceRef,
      INPUT_SOURCE_SHA: sha,
      INPUT_SOURCE_PR: pr,
      GITHUB_RUN_ID: String(runId),
      GITHUB_RUN_ATTEMPT: "1",
    },
    sleep: sleep || (() => new Promise((resolve) => setImmediate(resolve))),
    ...(now ? { now } : {}),
    writeFile: (name, data) => { files[name] = data; },
  });
  return { states, core, files };
}

// A fake clock: sleeping advances it.
function fakeClock() {
  const clock = { ms: Date.UTC(2026, 11, 18, 12, 0, 0), slept: [] };
  clock.now = () => clock.ms;
  clock.sleep = async (ms) => { clock.slept.push(ms); clock.ms += ms; };
  return clock;
}

function httpError(status, headers = {}, message = `HTTP ${status}`) {
  return Object.assign(new Error(message), { status, response: { status, headers } });
}

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

for (const returnRunIds of [true, false]) {
  test(`parallel parents keep their own platform runs (run ids from the API: ${returnRunIds})`, async () => {
    // B's Web run fails; only B may report that.
    const github = fakeGitHub({
      returnRunIds,
      conclusionFor: (run) =>
        run.inputs.source_sha === SHA_B && run.workflow_file === "tests-web.yml" ? "failure" : "success",
    });
    const [a, b] = await Promise.all([
      parent(github, { runId: 111, sha: SHA_A }),
      parent(github, { runId: 222, sha: SHA_B, pr: "295" }),
    ]);

    assert.equal(github.runs.length, 2 * WORKFLOW_FILES.length);
    for (const [result, sha, runId] of [[a, SHA_A, 111], [b, SHA_B, 222]]) {
      assert.deepEqual(result.states.map((s) => s.workflow_file), WORKFLOW_FILES);
      for (const st of result.states) {
        const run = github.runs.find((r) => String(r.id) === st.run_id);
        assert.ok(run, `${st.workflow_file} has a run`);
        assert.equal(run.workflow_file, st.workflow_file);
        assert.equal(run.inputs.source_sha, sha);
        assert.equal(run.inputs.dispatch_id, `rat-${runId}-1`);
      }
    }
    const idsA = new Set(a.states.map((s) => s.run_id));
    assert.ok(b.states.every((s) => !idsA.has(s.run_id)), "no run is claimed by both parents");

    assert.equal(a.core.outputs.any_failed, "false");
    assert.equal(b.core.outputs.any_failed, "true");
    assert.equal(b.states.find((s) => s.workflow_file === "tests-web.yml").conclusion, "failure");
    assert.equal(b.states.find((s) => s.workflow_file === "tests-web.yml").source_sha, SHA_B);
    assert.deepEqual(JSON.parse(a.files["downstream-results.json"]), a.states);
    assert.equal(github.runs.find((r) => r.inputs.source_pr === "295").display_title.includes("PR 295"), true);
  });
}

// 2026-12-18: a validation run read its Web run a second after the dispatch,
// still named "Web", refused it as foreign and failed with six green runs.
test("a run the dispatch API names is ours before its run name shows", async () => {
  // The names never show within the test; the runs complete before.
  const github = fakeGitHub({ titleAfterLooks: 99 });
  const { states, core, files } = await parent(github, { runId: 333, sha: SHA_A });
  assert.ok(github.runs.every((r) => r.display_title === TITLES[r.workflow_file]));
  assert.deepEqual(states.map((s) => s.conclusion), WORKFLOW_FILES.map(() => "success"));
  assert.deepEqual(
    states.map((s) => s.run_id),
    github.runs.map((r) => String(r.id))
  );
  assert.equal(core.outputs.any_failed, "false");
  assert.equal(JSON.parse(files["downstream-results.json"]).length, WORKFLOW_FILES.length);
});

test("without a run id, a run is looked up once its name shows the dispatch id", async () => {
  const github = fakeGitHub({ returnRunIds: false, titleAfterLooks: 1 });
  const listRuns = github.rest.actions.listWorkflowRuns;
  let lookups = 0;
  // Each lookup is one look at the runs: the names show on the first.
  github.rest.actions.listWorkflowRuns = async (params) => {
    lookups += 1;
    const res = await listRuns(params);
    for (const run of github.runs) {
      if (run.workflow_file === params.workflow_id) run.display_title = run.full_title;
    }
    return res;
  };
  const { states, core } = await parent(github, { runId: 334, sha: SHA_A });
  assert.deepEqual(states.map((s) => s.conclusion), WORKFLOW_FILES.map(() => "success"));
  assert.ok(lookups > WORKFLOW_FILES.length, "the first lookups found no named run");
  assert.equal(core.outputs.any_failed, "false");
});

test("without a run id, a run of another dispatch on the same commit is not adopted", async () => {
  const github = fakeGitHub({ returnRunIds: false });
  // A foreign Linux run of another parent, newest and on the same commit.
  github.runs.push({
    id: 1,
    workflow_file: "tests-linux.yml",
    inputs: { source_sha: SHA_B, dispatch_id: "rat-999-1" },
    display_title: runName("tests-linux.yml", { source_sha: SHA_B, dispatch_id: "rat-999-1" }),
    head_sha: SAME_HEAD_SHA,
    html_url: "https://github.com/o/r/actions/runs/1",
    status: "in_progress",
    conclusion: null,
    polls: 0,
  });
  const listRuns = github.rest.actions.listWorkflowRuns;
  // Our own Linux run never shows up.
  github.rest.actions.listWorkflowRuns = async (params) => {
    const res = await listRuns(params);
    if (params.workflow_id === "tests-linux.yml") {
      res.data.workflow_runs = res.data.workflow_runs.filter((r) => r.id === 1);
    }
    return res;
  };
  const clock = fakeClock();
  const core = fakeCore();
  const states = await runAllTests({
    github,
    context: { repo: { owner: "o", repo: "r" }, ref: "refs/heads/main" },
    core,
    env: { INPUT_SOURCE_SHA: SHA_A, GITHUB_RUN_ID: "444", GITHUB_RUN_ATTEMPT: "2" },
    sleep: clock.sleep,
    now: clock.now,
    writeFile: () => {},
  });
  const linux = states.find((s) => s.workflow_file === "tests-linux.yml");
  assert.equal(linux.run_id, "");
  assert.equal(linux.conclusion, "timed_out");
  assert.equal(states.filter((s) => s.conclusion === "success").length, WORKFLOW_FILES.length - 1);
  assert.ok(states.every((s) => s.dispatch_id === "rat-444-2"));
});

test("a failed dispatch fails its platform and the others still run", async () => {
  const github = fakeGitHub();
  const dispatch = github.rest.actions.createWorkflowDispatch;
  github.rest.actions.createWorkflowDispatch = async (params) => {
    if (params.workflow_id === "tests-windows.yml") throw new Error("HTTP 500");
    return dispatch(params);
  };
  const { states, core } = await parent(github, { runId: 555, sha: SHA_A });
  assert.equal(states.find((s) => s.workflow_file === "tests-windows.yml").conclusion, "dispatch_failed");
  assert.equal(states.filter((s) => s.conclusion === "success").length, WORKFLOW_FILES.length - 1);
  assert.equal(core.outputs.any_failed, "true");
});

test("ownsRun needs the exact dispatch id and the source SHA", () => {
  const title = `iOS · ${SHA_A} · [rat-12-1]`;
  assert.equal(ownsRun({ display_title: title }, "rat-12-1", SHA_A), true);
  assert.equal(ownsRun({ display_title: title }, "rat-12-1", ""), true);
  assert.equal(ownsRun({ display_title: title }, "rat-1-1", SHA_A), false);
  assert.equal(ownsRun({ display_title: `iOS · ${SHA_A} · [rat-12-11]` }, "rat-12-1", SHA_A), false);
  assert.equal(ownsRun({ display_title: title }, "rat-12-1", SHA_B), false);
  assert.equal(ownsRun({}, "rat-12-1", ""), false);
});

test("waiting costs one repository listing per poll", async () => {
  const github = fakeGitHub();
  const clock = fakeClock();
  const { states } = await parent(github, { runId: 666, sha: SHA_A, sleep: clock.sleep, now: clock.now });
  assert.ok(states.every((s) => s.conclusion === "success"));
  assert.equal(github.calls.get, 0, "no per-run requests while every run is listed");
  assert.equal(github.calls.list, 2);
  assert.ok(clock.slept.every((ms) => ms === 30_000));
});

test("a run missing from the listing is fetched alone", async () => {
  const github = fakeGitHub();
  const list = github.rest.actions.listWorkflowRunsForRepo;
  github.rest.actions.listWorkflowRunsForRepo = async (params) => {
    const res = await list(params);
    // More than 100 newer runs pushed our macOS run off the first page.
    const macos = github.runs.find((r) => r.workflow_file === "tests-macos.yml");
    res.data.workflow_runs = res.data.workflow_runs.filter((r) => r.id !== macos.id);
    macos.polls -= 1;
    return res;
  };
  const { states } = await parent(github, { runId: 667, sha: SHA_A });
  assert.ok(states.every((s) => s.conclusion === "success"));
  assert.ok(github.calls.get >= 2);
});

test("API errors and rate limits while waiting delay the poll instead of failing it", async () => {
  const github = fakeGitHub();
  const clock = fakeClock();
  const resetSeconds = Math.floor(clock.ms / 1000) + 600;
  const failures = [
    httpError(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetSeconds) }),
    httpError(429, { "retry-after": "90" }),
    httpError(502),
  ];
  const list = github.rest.actions.listWorkflowRunsForRepo;
  github.rest.actions.listWorkflowRunsForRepo = async (params) => {
    if (failures.length > 0) throw failures.shift();
    return list(params);
  };
  const { states, core, files } = await parent(github, { runId: 668, sha: SHA_A, sleep: clock.sleep, now: clock.now });
  assert.ok(states.every((s) => s.conclusion === "success"), JSON.stringify(states));
  assert.equal(core.outputs.any_failed, "false");
  assert.ok(files["downstream-results.json"]);
  // Until the rate limit resets, then Retry-After, then the regular interval.
  assert.deepEqual(clock.slept.slice(0, 3), [600_000, 90_000, 30_000]);
  assert.equal(core.messages.filter((m) => m.startsWith("warning: Polling the platform runs failed")).length, 3);
});

test("an error reading one run does not hold up the others", async () => {
  const github = fakeGitHub();
  const clock = fakeClock();
  const list = github.rest.actions.listWorkflowRunsForRepo;
  const runOf = (file) => github.runs.find((r) => r.workflow_file === file);
  const unlisted = ["tests-ios.yml", "tests-macos.yml"];
  github.rest.actions.listWorkflowRunsForRepo = async (params) => {
    const res = await list(params);
    // The iOS and macOS runs (first in the list) are never listed: both are
    // read alone. Reading iOS fails (it was deleted); macOS reads fine.
    res.data.workflow_runs = res.data.workflow_runs.filter(
      (r) => !unlisted.some((file) => runOf(file).id === r.id)
    );
    return res;
  };
  const getRun = github.rest.actions.getWorkflowRun;
  github.rest.actions.getWorkflowRun = async (params) => {
    if (params.run_id === runOf("tests-ios.yml").id) throw httpError(404);
    return getRun(params);
  };
  const { states } = await parent(github, { runId: 673, sha: SHA_A, sleep: clock.sleep, now: clock.now });
  assert.equal(states.find((s) => s.workflow_file === "tests-ios.yml").conclusion, "timed_out");
  assert.deepEqual(
    states.filter((s) => s.workflow_file !== "tests-ios.yml").map((s) => s.conclusion),
    Array(WORKFLOW_FILES.length - 1).fill("success")
  );
});

test("without run ids, a lookup error for one platform does not hold up the others", async () => {
  const github = fakeGitHub({ returnRunIds: false });
  const clock = fakeClock();
  const listRuns = github.rest.actions.listWorkflowRuns;
  // Looking up iOS (first in the list) always fails; the others work.
  github.rest.actions.listWorkflowRuns = async (params) => {
    if (params.workflow_id === "tests-ios.yml") throw httpError(404);
    return listRuns(params);
  };
  const { states } = await parent(github, { runId: 674, sha: SHA_A, sleep: clock.sleep, now: clock.now });
  assert.equal(states.find((s) => s.workflow_file === "tests-ios.yml").conclusion, "timed_out");
  assert.deepEqual(
    states.filter((s) => s.workflow_file !== "tests-ios.yml").map((s) => s.conclusion),
    Array(WORKFLOW_FILES.length - 1).fill("success")
  );
});

test("a rate limit without headers while reading single runs stops the round", async () => {
  const github = fakeGitHub();
  const clock = fakeClock();
  const list = github.rest.actions.listWorkflowRunsForRepo;
  github.rest.actions.listWorkflowRunsForRepo = async (params) => {
    const res = await list(params);
    for (const run of github.runs) run.polls -= 1;
    res.data.workflow_runs = [];
    return res;
  };
  const get = github.rest.actions.getWorkflowRun;
  let limited = 1;
  let reads = 0;
  github.rest.actions.getWorkflowRun = async (params) => {
    reads += 1;
    if (limited > 0) { limited -= 1; throw httpError(403, {}, "You have exceeded a secondary rate limit."); }
    return get(params);
  };
  const { states } = await parent(github, { runId: 675, sha: SHA_A, sleep: clock.sleep, now: clock.now });
  assert.ok(states.every((s) => s.conclusion === "success"), JSON.stringify(states));
  assert.equal(clock.slept[0], 60_000);
  // The first read was limited: no other run was read in that round.
  assert.equal(reads, 1 + 2 * WORKFLOW_FILES.length);
});

test("a rate limit while reading single runs waits for the reset", async () => {
  const github = fakeGitHub();
  const clock = fakeClock();
  const list = github.rest.actions.listWorkflowRunsForRepo;
  github.rest.actions.listWorkflowRunsForRepo = async (params) => {
    const res = await list(params);
    // Nothing is listed: every run is read on its own.
    for (const run of github.runs) run.polls -= 1;
    res.data.workflow_runs = [];
    return res;
  };
  const get = github.rest.actions.getWorkflowRun;
  let limited = 1;
  github.rest.actions.getWorkflowRun = async (params) => {
    if (limited > 0) { limited -= 1; throw httpError(429, { "retry-after": "120" }); }
    return get(params);
  };
  const { states } = await parent(github, { runId: 674, sha: SHA_A, sleep: clock.sleep, now: clock.now });
  assert.ok(states.every((s) => s.conclusion === "success"), JSON.stringify(states));
  assert.equal(clock.slept[0], 120_000);
});

test("API errors while looking up runs are retried", async () => {
  const github = fakeGitHub({ returnRunIds: false });
  const clock = fakeClock();
  let failures = 2;
  const list = github.rest.actions.listWorkflowRuns;
  github.rest.actions.listWorkflowRuns = async (params) => {
    if (failures > 0) { failures -= 1; throw httpError(500); }
    return list(params);
  };
  const { states } = await parent(github, { runId: 669, sha: SHA_A, sleep: clock.sleep, now: clock.now });
  assert.ok(states.every((s) => s.conclusion === "success"), JSON.stringify(states));
  assert.equal(new Set(states.map((s) => s.run_id)).size, WORKFLOW_FILES.length);
});

test("results, output and summary are written however the wait ends", async () => {
  // Polling never succeeds: the overall deadline ends the wait.
  const github = fakeGitHub();
  github.rest.actions.listWorkflowRunsForRepo = async () => { throw httpError(500); };
  github.rest.actions.getWorkflowRun = async () => { throw httpError(500); };
  const clock = fakeClock();
  const timedOut = await parent(github, { runId: 670, sha: SHA_A, sleep: clock.sleep, now: clock.now });
  assert.ok(timedOut.states.every((s) => s.conclusion === "timed_out"));
  assert.ok(timedOut.states.every((s) => s.run_id), "timed-out runs keep their id for the log download");
  assert.equal(timedOut.core.outputs.any_failed, "true");
  assert.equal(JSON.parse(timedOut.files["downstream-results.json"]).length, WORKFLOW_FILES.length);

  // Something unexpected throws mid-wait.
  const broken = await parent(fakeGitHub(), {
    runId: 671,
    sha: SHA_A,
    sleep: async () => { throw new Error("boom"); },
  });
  assert.ok(broken.states.every((s) => s.conclusion === "timed_out"));
  assert.equal(broken.core.outputs.any_failed, "true");
  assert.equal(JSON.parse(broken.files["downstream-results.json"]).length, WORKFLOW_FILES.length);
  assert.ok(broken.core.messages.some((m) => m.includes("stopped early") && m.includes("boom")));
});

test("the source ref is passed on but never logged", async () => {
  const github = fakeGitHub();
  const sourceRef = "refs/heads/private-branch-name";
  const { core } = await parent(github, { runId: 672, sha: SHA_A, sourceRef });
  assert.ok(github.runs.every((r) => r.inputs.source_ref === sourceRef));
  assert.ok(github.runs.every((r) => !r.display_title.includes("private-branch-name")));
  assert.ok(core.messages.every((m) => !m.includes("private-branch-name")), core.messages.join("\n"));
});

test("backoffMs waits for the rate limit reset, Retry-After or the interval", () => {
  const nowMs = 1_000_000;
  assert.equal(backoffMs(httpError(429, { "retry-after": "5" }), nowMs, 30_000), 5_000);
  assert.equal(
    backoffMs(httpError(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1060" }), nowMs, 30_000),
    60_000
  );
  // A reset in the past still waits a second; a far one is capped.
  assert.equal(backoffMs(httpError(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1" }), nowMs, 30_000), 1_000);
  assert.equal(backoffMs(httpError(429, { "retry-after": "86400" }), nowMs, 30_000), 10 * 60 * 1000);
  assert.equal(backoffMs(httpError(403, { "x-ratelimit-remaining": "12" }), nowMs, 30_000), 30_000);
  assert.equal(backoffMs(new Error("socket hang up"), nowMs, 30_000), 30_000);
  // Rate limits without headers: at least a minute.
  assert.equal(backoffMs(httpError(429), nowMs, 30_000), 60_000);
  assert.equal(backoffMs(httpError(429), nowMs, 0), 60_000);
  assert.equal(
    backoffMs(httpError(403, {}, "You have exceeded a secondary rate limit."), nowMs, 5_000),
    60_000
  );
  assert.equal(backoffMs(httpError(403, {}, "Resource not accessible by integration"), nowMs, 30_000), 30_000);
});

test("the workflows' run names carry SHA, PR and dispatch id, but no source ref", () => {
  const dir = path.join(__dirname, "..", "workflows");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".yml"));
  const named = files.filter((f) => /^run-name:/m.test(fs.readFileSync(path.join(dir, f), "utf8")));
  for (const f of [...WORKFLOW_FILES, "tests-all.yml"]) {
    assert.ok(named.includes(f), `${f} has a run-name`);
  }
  for (const f of named) {
    const text = fs.readFileSync(path.join(dir, f), "utf8");
    const runNameExpr = /^run-name: >-\n\s+(.+)$/m.exec(text);
    assert.ok(runNameExpr, `${f}: run-name is one folded line`);
    const expr = runNameExpr[1];
    assert.ok(expr.includes("${{ inputs.source_sha || 'no source_sha' }}"), `${f}: ${expr}`);
    assert.ok(expr.includes("${{ inputs.source_pr && format(' · PR {0}', inputs.source_pr) || '' }}"), `${f}: ${expr}`);
    assert.ok(expr.includes("${{ inputs.dispatch_id && format(' · [{0}]', inputs.dispatch_id) || '' }}"), `${f}: ${expr}`);
    assert.doesNotMatch(expr, /source_ref|source_repo/, `${f}: run names are public`);
    assert.match(text, /^\s+dispatch_id:\n/m, `${f}: has a dispatch_id input`);
  }
});
