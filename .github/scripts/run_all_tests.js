// Dispatcher of the "Run All Tests" workflow (tests-all.yml): starts the
// platform test workflows, waits for them and records their results.
//
// Several "Run All Tests" runs may dispatch at the same time, all on the same
// branch and commit of this repository, so neither branch, commit, actor nor
// creation time tells their platform runs apart. Each platform run is tied to
// one run attempt of this workflow by a dispatch id instead:
// - the dispatch API returns the id of the run it created
//   (`return_run_details`);
// - the platform workflows put the source SHA and the dispatch id into their
//   run name (`run-name`), and a run whose name lacks them is never taken as
//   ours. Without a run id from the API the run is looked up by that name, and
//   only by it.
//
// Waiting costs one API call per poll (one listing of this repository's runs),
// API errors and rate limits only delay the next poll, and the results file,
// the step output and the summary are written however the wait ends.
//
// Called from actions/github-script (tests-all.yml). Tests:
//   node --test .github/scripts/run_all_tests.test.js

"use strict";

const fs = require("fs");

// Dispatch slowest/macOS-limited workflows first so they claim runner
// capacity immediately without waiting behind faster jobs.
const WORKFLOW_FILES = [
  "tests-ios.yml",
  "tests-macos.yml",
  "tests-android.yml",
  "tests-linux.yml",
  "tests-windows.yml",
  "tests-web.yml",
];

const RESULTS_FILE = "downstream-results.json";
const OVERALL_TIMEOUT_MS = 220 * 60 * 1000;
const DISCOVERY_TIMEOUT_MS = 5 * 60 * 1000;
const DISCOVERY_INTERVAL_MS = 5000;
const POLL_INTERVAL_MS = 30_000;
const MAX_BACKOFF_MS = 10 * 60 * 1000;
// GitHub: after a secondary rate limit without retry-after, wait at least a
// minute.
const RATE_LIMIT_WAIT_MS = 60_000;

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Whether a run (as returned by the API) belongs to this dispatch.
function ownsRun(run, dispatchId, sourceSha) {
  const title = (run && run.display_title) || "";
  return title.includes(`[${dispatchId}]`) && (!sourceSha || title.includes(sourceSha));
}

// How long to wait after a failed API call: until the rate limit resets when
// the API says so, at least a minute after a rate limit that does not, and
// otherwise the regular interval.
function backoffMs(error, nowMs, fallbackMs) {
  const headers = (error && error.response && error.response.headers) || {};
  const retryAfter = Number(headers["retry-after"]);
  if (retryAfter > 0) {
    return Math.min(retryAfter * 1000, MAX_BACKOFF_MS);
  }
  const reset = Number(headers["x-ratelimit-reset"]);
  if (String(headers["x-ratelimit-remaining"]) === "0" && reset > 0) {
    return Math.min(Math.max(reset * 1000 - nowMs, 1000), MAX_BACKOFF_MS);
  }
  const status = error && error.status;
  if (status === 429 || (status === 403 && /rate limit/i.test((error && error.message) || ""))) {
    return Math.max(fallbackMs, RATE_LIMIT_WAIT_MS);
  }
  return fallbackMs;
}

function describe(error) {
  const status = error && error.status ? `HTTP ${error.status}: ` : "";
  return `${status}${(error && error.message) || error}`;
}

async function runAllTests({
  github,
  context,
  core,
  env = process.env,
  sleep = defaultSleep,
  now = Date.now,
  writeFile = fs.writeFileSync,
  workflowFiles = WORKFLOW_FILES,
}) {
  const { owner, repo } = context.repo;
  // The platform workflows run from this branch or tag. A workflow dispatch
  // needs a branch or tag; a commit SHA is refused.
  const refInput = (env.INPUT_REF || "").trim();
  const ref = refInput || context.ref.replace(/^refs\/(heads|tags)\//, "");
  const sourceRef = (env.INPUT_SOURCE_REF || "").trim();
  const sourceSha = (env.INPUT_SOURCE_SHA || "").trim();
  let sourcePr = (env.INPUT_SOURCE_PR || "").trim();

  // Derive PR number from a refs/pull/<n>/... ref when not explicitly provided.
  const pullMatch = /^refs\/pull\/(\d+)\//.exec(sourceRef);
  if (!sourcePr && pullMatch) {
    sourcePr = pullMatch[1];
  }

  const dispatchId = `rat-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT || "1"}`;
  const token = `[${dispatchId}]`;
  const dispatchInputs = {
    ...(sourceRef ? { source_ref: sourceRef } : {}),
    ...(sourceSha ? { source_sha: sourceSha } : {}),
    ...(sourcePr ? { source_pr: sourcePr } : {}),
    dispatch_id: dispatchId,
  };

  const startedAtMs = now();
  const deadlineMs = startedAtMs + OVERALL_TIMEOUT_MS;
  const createdSince = `>=${new Date(startedAtMs - 60_000).toISOString().replace(/\.\d{3}Z$/, "Z")}`;

  // The source ref may name a private branch: log only whether it is set.
  core.info(
    `Source: sha=${sourceSha || "-"} ref=${sourceRef ? "(set)" : "-"} pr=${sourcePr || "-"}; ` +
    `dispatch id ${dispatchId}; platform workflows on ref=${ref}`
  );

  const states = workflowFiles.map((workflowFile) => ({
    workflow_file: workflowFile,
    ref,
    source_sha: sourceSha,
    dispatch_id: dispatchId,
    run_id: "",
    run_url: "",
    status: "pending",
    conclusion: "",
  }));
  const open = () => states.filter((s) => s.status !== "completed");
  const undiscovered = () => open().filter((s) => !s.run_id);

  // A run's name lacks our dispatch id or source SHA: its result never counts,
  // and its id leaves run_id so no step downloads its logs as ours.
  const refuse = (st, run) => {
    core.error(
      `${st.workflow_file} (${st.run_id}) is not this dispatch: run name ` +
      `${JSON.stringify(run.display_title || "")} lacks ${token}` +
      (sourceSha ? ` or ${sourceSha}` : "")
    );
    st.foreign_run_id = st.run_id;
    st.run_id = "";
    st.run_url = "";
    st.status = "completed";
    st.conclusion = "foreign_run";
  };
  const update = (st, run, checked) => {
    if (!checked.has(st.run_id)) {
      if (!ownsRun(run, dispatchId, sourceSha)) {
        refuse(st, run);
        return;
      }
      checked.add(st.run_id);
    }
    const prevStatus = st.status;
    st.status = run.status || "unknown";
    st.conclusion = run.conclusion || "";
    if (st.status !== prevStatus || st.status === "completed") {
      core.info(`${st.workflow_file} (${st.run_id}): status=${st.status} conclusion=${st.conclusion}`);
    }
  };

  try {
    // 1) Dispatch every workflow; the API answers with the id of the new run.
    for (const st of states) {
      try {
        const res = await github.rest.actions.createWorkflowDispatch({
          owner,
          repo,
          workflow_id: st.workflow_file,
          ref,
          inputs: dispatchInputs,
          return_run_details: true,
        });
        const runId = res && res.data && res.data.workflow_run_id;
        if (runId) {
          st.run_id = String(runId);
          st.run_url = res.data.html_url || "";
          st.status = "queued";
          core.info(`Dispatched ${st.workflow_file}: run id=${st.run_id} url=${st.run_url}`);
        } else {
          core.info(
            `Dispatched ${st.workflow_file} (HTTP ${res && res.status}, no run id); ` +
            `looking it up by ${token}`
          );
        }
      } catch (e) {
        st.status = "completed";
        st.conclusion = "dispatch_failed";
        core.error(`Dispatch of ${st.workflow_file} on ref=${ref} failed: ${describe(e)}`);
      }
    }

    // 2) Runs the API did not name: find them by the dispatch id in the run
    // name, and only by it.
    const discoveryDeadlineMs = Math.min(deadlineMs, now() + DISCOVERY_TIMEOUT_MS);
    while (undiscovered().length > 0 && now() < discoveryDeadlineMs) {
      let waitMs = DISCOVERY_INTERVAL_MS;
      for (const st of undiscovered()) {
        let runs;
        try {
          runs = await github.rest.actions.listWorkflowRuns({
            owner,
            repo,
            workflow_id: st.workflow_file,
            event: "workflow_dispatch",
            created: createdSince,
            per_page: 100,
          });
        } catch (e) {
          core.warning(`Looking up ${st.workflow_file} failed (${describe(e)}); retrying`);
          waitMs = Math.max(waitMs, backoffMs(e, now(), DISCOVERY_INTERVAL_MS));
          break;
        }
        const mine = ((runs.data && runs.data.workflow_runs) || [])
          .filter((run) => ownsRun(run, dispatchId, sourceSha))
          .sort((a, b) => a.id - b.id);
        if (mine.length > 1) {
          core.warning(`${st.workflow_file}: ${mine.length} runs carry ${token}; using the first (${mine[0].id})`);
        }
        if (mine.length > 0) {
          st.run_id = String(mine[0].id);
          st.run_url = mine[0].html_url || "";
          st.status = "queued";
          core.info(`Found ${st.workflow_file}: run id=${st.run_id} url=${st.run_url}`);
        }
      }
      if (undiscovered().length > 0) {
        await sleep(Math.min(waitMs, Math.max(discoveryDeadlineMs - now(), 0)));
      }
    }
    for (const st of undiscovered()) {
      st.status = "completed";
      st.conclusion = "timed_out";
      core.warning(`No run of ${st.workflow_file} carries ${token} (ref=${ref}).`);
    }

    // 3) Wait until every run completes (or the overall deadline). One poll is
    // one listing of this repository's runs since the dispatch; a run missing
    // from it (only if more than 100 runs started since) is fetched alone. Each
    // run is checked once against the dispatch id and source SHA in its name
    // before its result counts.
    const checked = new Set();
    while (open().length > 0 && now() < deadlineMs) {
      let waitMs = POLL_INTERVAL_MS;
      try {
        const listed = await github.rest.actions.listWorkflowRunsForRepo({
          owner,
          repo,
          event: "workflow_dispatch",
          created: createdSince,
          per_page: 100,
        });
        const byId = new Map(
          ((listed.data && listed.data.workflow_runs) || []).map((run) => [String(run.id), run])
        );
        const missing = [];
        for (const st of open()) {
          const run = byId.get(st.run_id);
          if (run) {
            update(st, run, checked);
          } else {
            missing.push(st);
          }
        }
        // Fetched one by one: an error on one run does not hold up the others.
        for (const st of missing) {
          try {
            const run = (await github.rest.actions.getWorkflowRun({
              owner,
              repo,
              run_id: Number(st.run_id),
            })).data || {};
            update(st, run, checked);
          } catch (e) {
            const retryMs = backoffMs(e, now(), 0);
            core.warning(`Reading ${st.workflow_file} (${st.run_id}) failed (${describe(e)}); retrying`);
            if (retryMs > 0) {
              // Rate limited: the other runs can wait for the next poll.
              waitMs = Math.max(waitMs, retryMs);
              break;
            }
          }
        }
      } catch (e) {
        waitMs = backoffMs(e, now(), POLL_INTERVAL_MS);
        core.warning(`Polling the platform runs failed (${describe(e)}); next try in ${Math.round(waitMs / 1000)} s`);
      }
      if (open().length > 0) {
        await sleep(Math.min(waitMs, Math.max(deadlineMs - now(), 0)));
      }
    }
  } catch (e) {
    core.error(`Run All Tests stopped early: ${describe(e)}`);
  } finally {
    for (const st of open()) {
      st.status = "completed";
      st.conclusion = "timed_out";
      core.warning(`Timed out waiting for ${st.workflow_file} run id=${st.run_id || "-"} to complete.`);
    }

    const anyFailed = states.some((s) => s.conclusion !== "success");
    writeFile(RESULTS_FILE, JSON.stringify(states, null, 2));
    core.setOutput("any_failed", anyFailed ? "true" : "false");

    await core.summary
      .addHeading("Run All Tests — Downstream Results")
      .addRaw(`Source SHA: ${sourceSha || "-"} · dispatch id: ${dispatchId}`, true)
      .addTable([
        [
          { data: "Workflow", header: true },
          { data: "Conclusion", header: true },
          { data: "Run", header: true },
        ],
        ...states.map((s) => [
          s.workflow_file,
          s.conclusion || "unknown",
          s.run_url ? `<a href="${s.run_url}">${s.run_id}</a>` : (s.foreign_run_id ? `refused ${s.foreign_run_id}` : "n/a"),
        ]),
      ])
      .write();
  }

  return states;
}

module.exports = { runAllTests, ownsRun, backoffMs, WORKFLOW_FILES };
