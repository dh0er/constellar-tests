// Tests of run_all_tests.js against a fake GitHub API:
//   node --test .github/scripts/run_all_tests.test.js
"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { runAllTests, ownsRun, WORKFLOW_FILES } = require("./run_all_tests.js");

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

// Mirror of the platform workflows' `run-name` expression.
function runName(workflowFile, inputs) {
  const source = inputs.source_sha || inputs.source_ref || "default branch";
  const pr = inputs.source_pr ? ` · PR ${inputs.source_pr}` : "";
  const dispatch = inputs.dispatch_id ? ` · [${inputs.dispatch_id}]` : "";
  return `${TITLES[workflowFile]} · ${source}${pr}${dispatch}`;
}

function fakeGitHub({ returnRunIds = true, conclusionFor = () => "success" } = {}) {
  let nextId = 1000;
  const runs = [];
  const github = {
    runs,
    rest: {
      actions: {
        async createWorkflowDispatch(params) {
          assert.equal(params.return_run_details, true);
          assert.doesNotMatch(params.ref, /^[0-9a-f]{40}$/, "dispatch needs a branch or tag");
          const run = {
            id: nextId++,
            workflow_file: params.workflow_id,
            inputs: params.inputs,
            display_title: runName(params.workflow_id, params.inputs),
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
            .map(({ inputs, polls, ...rest }) => rest);
          return { data: { workflow_runs: workflowRuns } };
        },
        async getWorkflowRun({ run_id }) {
          const run = runs.find((r) => r.id === run_id);
          run.polls += 1;
          if (run.polls >= 2) {
            run.status = "completed";
            run.conclusion = conclusionFor(run);
          }
          const { inputs, polls, ...rest } = run;
          return { data: { ...rest } };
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

async function parent(github, { runId, sha, pr = "" }) {
  const core = fakeCore();
  const files = {};
  const states = await runAllTests({
    github,
    context: { repo: { owner: "o", repo: "r" }, ref: "refs/heads/main", sha: SAME_HEAD_SHA },
    core,
    env: {
      INPUT_REF: "",
      INPUT_SOURCE_REF: "",
      INPUT_SOURCE_SHA: sha,
      INPUT_SOURCE_PR: pr,
      GITHUB_RUN_ID: String(runId),
      GITHUB_RUN_ATTEMPT: "1",
    },
    sleep: () => new Promise((resolve) => setImmediate(resolve)),
    writeFile: (name, data) => { files[name] = data; },
  });
  return { states, core, files };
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

test("a run whose name lacks the dispatch id is never taken as ours", async () => {
  const github = fakeGitHub();
  const dispatch = github.rest.actions.createWorkflowDispatch;
  github.rest.actions.createWorkflowDispatch = async (params) => {
    const res = await dispatch(params);
    if (params.workflow_id === "tests-ios.yml") {
      github.runs.find((r) => r.id === res.data.workflow_run_id).display_title = "iOS";
    }
    return res;
  };
  const { states, core } = await parent(github, { runId: 333, sha: SHA_A });
  assert.equal(states.find((s) => s.workflow_file === "tests-ios.yml").conclusion, "foreign_run");
  assert.equal(core.outputs.any_failed, "true");
  assert.ok(core.messages.some((m) => m.startsWith("error: tests-ios.yml")));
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
  let clock = 0;
  const core = fakeCore();
  const states = await runAllTests({
    github,
    context: { repo: { owner: "o", repo: "r" }, ref: "refs/heads/main" },
    core,
    env: { INPUT_SOURCE_SHA: SHA_A, GITHUB_RUN_ID: "444", GITHUB_RUN_ATTEMPT: "2" },
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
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
