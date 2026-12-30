// Splits the `host` role of the source repository's Linux runner script
// (static analysis, unit and harness tests) between two parallel jobs.
//
//   node .github/scripts/split_host_role.mjs <path to run-tests.sh>
//
// TEST_HOST_PART (job env) names what a job leaves out:
//   unit     everything of the role except the harness tests
//   harness  everything of the role except static analysis and the unit tests
// Each part subtracts one suite instead of listing its own, so a suite the
// source adds to the role runs in both jobs rather than in none.
//
// A source ref whose script knows TEST_HOST_PART itself stays as it is. Older
// refs get the same block inserted into the checkout. A script that no longer
// looks as expected is an error: two jobs that both run everything, or leave
// out the wrong suite, must not pass as a split.

import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const PARTS = ["unit", "harness"];

const BLOCK = `
# Inserted by dh0er/constellar-tests (.github/scripts/split_host_role.mjs).
if [[ "\${RUNNER_ROLE}" == "host" ]]; then
  case "\${TEST_HOST_PART:-all}" in
    all) ;;
    unit) RUN_HARNESS=0 ;;
    harness) RUN_UNIT=0 ;;
    *)
      echo "Unknown TEST_HOST_PART=\${TEST_HOST_PART} (expected: all|unit|harness)" >&2
      exit 2
      ;;
  esac
fi
`;

/** The script with support for TEST_HOST_PART, unchanged if it has it. */
export function withHostParts(script) {
  if (/\$\{TEST_HOST_PART\b/.test(script)) return script;

  const roles = /^case "\$\{RUNNER_ROLE\}" in\n[\s\S]*?^esac\n/m.exec(script);
  if (!roles) throw new Error("no `case \"${RUNNER_ROLE}\" in … esac` block found");
  const host = /^  host\)\n([\s\S]*?)^    ;;\n/m.exec(roles[0])?.[1] ?? "";
  const end = roles.index + roles[0].length;
  for (const suite of ["UNIT", "HARNESS"]) {
    if (!host.includes(`    RUN_${suite}=1\n`)) {
      throw new Error(`the host role does not set RUN_${suite}=1`);
    }
    if (!script.slice(end).includes(`if [[ "\${RUN_${suite}}" == "1" ]]; then\n`)) {
      throw new Error(`no suite depends on RUN_${suite}`);
    }
  }
  return script.slice(0, end) + BLOCK + script.slice(end);
}

function main([path]) {
  const part = process.env.TEST_HOST_PART;
  if (!path || !PARTS.includes(part)) {
    throw new Error(`usage: TEST_HOST_PART=${PARTS.join("|")} split_host_role.mjs <run-tests.sh>`);
  }
  const script = readFileSync(path, "utf8");
  const split = withHostParts(script);
  if (split === script) {
    console.log(`The source ref supports TEST_HOST_PART itself (part: ${part}).`);
  } else {
    writeFileSync(path, split); // keeps the mode of the existing file
    console.log(`Added TEST_HOST_PART to the source checkout (part: ${part}).`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`::error::split_host_role: ${error.message}`);
    process.exit(1);
  }
}
