## Status
[![macOS](https://github.com/dh0er/constellar-tests/actions/workflows/tests-macos.yml/badge.svg)](https://github.com/dh0er/constellar-tests/actions/workflows/tests-macos.yml)&nbsp;&nbsp;&nbsp;
[![Windows](https://github.com/dh0er/constellar-tests/actions/workflows/tests-windows.yml/badge.svg)](https://github.com/dh0er/constellar-tests/actions/workflows/tests-windows.yml)&nbsp;&nbsp;&nbsp;
[![Linux](https://github.com/dh0er/constellar-tests/actions/workflows/tests-linux.yml/badge.svg)](https://github.com/dh0er/constellar-tests/actions/workflows/tests-linux.yml)&nbsp;&nbsp;&nbsp;
[![Android](https://github.com/dh0er/constellar-tests/actions/workflows/tests-android.yml/badge.svg)](https://github.com/dh0er/constellar-tests/actions/workflows/tests-android.yml)&nbsp;&nbsp;&nbsp;
[![iOS](https://github.com/dh0er/constellar-tests/actions/workflows/tests-ios.yml/badge.svg)](https://github.com/dh0er/constellar-tests/actions/workflows/tests-ios.yml)&nbsp;&nbsp;&nbsp;
[![Web](https://github.com/dh0er/constellar-tests/actions/workflows/tests-web.yml/badge.svg)](https://github.com/dh0er/constellar-tests/actions/workflows/tests-web.yml)

## Dispatch

Every workflow here runs only on `workflow_dispatch`, mostly from the source
repository (inputs `source_sha`, `source_pr`, `dispatch_id`).

- **Run names** carry the source commit, the PR and the dispatch id:
  `iOS · <source_sha> · PR 295 · [rat-<run id>-<attempt>]`. Find the runs of
  a commit by its full SHA:

  ```bash
  gh run list -R dh0er/constellar-tests --workflow tests-all.yml \
    --json databaseId,displayTitle,status,conclusion \
    --jq '.[] | select(.displayTitle | contains("<source_sha>"))'
  ```

- **PR tests** (`tests-pr.yml`) is the fast parallel PR gate: two Linux jobs
  (`host` for static analysis, unit and harness suites; `vps-sql` for VPS
  renderer contracts, Linux tool tests, tracked-secrets `--checkers-only`, Edge
  dependency graph and Supabase SQL contract suites) with zero macOS runners and
  zero Layer-2 integration shards.
- **Run All Tests** (`tests-all.yml`) dispatches the six platform workflows
  with its own dispatch id `rat-<run id>-<attempt>` and takes the id of each
  platform run from the dispatch API; without one it looks the run up by that
  dispatch id in the run name. It never takes a run by branch, commit, actor
  or time, so parallel runs cannot pick up each other's platform results.
  GitHub shows a new run's name only seconds after the dispatch (until then
  the bare workflow name), so a run id from the API is not checked by name.
  While waiting it lists this repository's runs once every 30 s, waits out API
  errors and rate limits, and writes its results and job summary (the six
  runs) however the wait ends. Logic and tests:
  `.github/scripts/run_all_tests.js`,
  `node --test .github/scripts/run_all_tests.test.js`.
