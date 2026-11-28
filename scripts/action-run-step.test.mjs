/**
 * Executes the composite Action's real `run:` scripts (parsed out of
 * `action.yml`) against a stub `EXEC` that records its argv.
 *
 * Guards two regressions:
 * - inputs must reach scripts through `env:`, never via `${{ ... }}` in script
 *   text (script injection);
 * - values must reach codemap as argv entries — no word-splitting, glob
 *   expansion, or shell evaluation of `params` / `--state-dir` / etc.
 */

import { describe, expect, it, beforeAll, afterAll } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ACTION_YML = join(import.meta.dirname, "..", "action.yml");
const STEPS = Bun.YAML.parse(readFileSync(ACTION_YML, "utf8")).runs.steps;
const RUN_STEP = STEPS.find((step) => step.name === "Run codemap");

const STUB_EXEC = `#!/usr/bin/env bash
: > "$ARGV_OUT"
for arg in "$@"; do printf '%s\\0' "$arg" >> "$ARGV_OUT"; done
`;

let workRoot;

beforeAll(() => {
  workRoot = join(tmpdir(), `codemap-action-run-${process.pid}`);
  rmSync(workRoot, { recursive: true, force: true });
  mkdirSync(workRoot, { recursive: true });
});

afterAll(() => {
  rmSync(workRoot, { recursive: true, force: true });
});

/**
 * Run the `Run codemap` step's script with a stub EXEC.
 * @param {Record<string, string>} env
 * @returns {{ status: number | null; stderr: string; stdout: string; argv: string[]; sideEffects: string[] }}
 */
function runCodemapStep(env) {
  if (!RUN_STEP) throw new Error('action.yml has no "Run codemap" step');

  const dir = join(workRoot, "step");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });

  const execPath = join(dir, "stub-exec");
  writeFileSync(execPath, STUB_EXEC);
  chmodSync(execPath, 0o755);
  // A file the shell would glob to if globbing were left enabled.
  writeFileSync(join(dir, "glob-target"), "");

  const argvOut = join(dir, "argv.bin");
  const result = spawnSync("bash", ["-c", RUN_STEP.run], {
    cwd: dir,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      ARGV_OUT: argvOut,
      EXEC: execPath,
      MODE: "recipe",
      RECIPE: "",
      PARAMS: "",
      BASELINE: "",
      AUDIT_BASE: "",
      CHANGED_SINCE: "",
      GROUP_BY: "",
      COMMAND: "",
      FORMAT: "json",
      OUTPUT_PATH: join(dir, "out.json"),
      FAIL_ON: "never",
      STATE_DIR: "",
      BASE_REF: "",
      GITHUB_OUTPUT: join(dir, "github-output"),
      ...env,
    },
  });

  const argv = existsSync(argvOut)
    ? readFileSync(argvOut, "utf8").split("\0").slice(0, -1)
    : [];
  const sideEffects = readdirSync(dir)
    .filter(
      (name) =>
        !["argv.bin", "github-output", "out.json", "stub-exec"].includes(name),
    )
    .sort();
  return {
    status: result.status,
    stderr: result.stderr,
    stdout: result.stdout,
    argv,
    sideEffects,
  };
}

describe("action.yml `Run codemap` step", () => {
  it("keeps every expression out of run: script text", () => {
    const offenders = STEPS.filter(
      (step) => typeof step.run === "string" && step.run.includes("${{"),
    ).map((step) => step.name);
    expect(offenders).toEqual([]);
  });

  it("passes params with spaces and shell metacharacters through intact", () => {
    const params = [
      "name=hello world",
      "pattern=$(touch pwned) ; rm -rf *",
      "glob=*",
    ].join("\n");

    const result = runCodemapStep({
      MODE: "recipe",
      RECIPE: "deprecated-symbols",
      PARAMS: params,
      BASELINE: "baseline with spaces",
      CHANGED_SINCE: "origin/main~1",
      GROUP_BY: "directory",
      STATE_DIR: ".codemap state",
    });

    expect(result.status).toBe(0);
    expect(result.argv).toEqual([
      "--state-dir",
      ".codemap state",
      "query",
      "--recipe",
      "deprecated-symbols",
      "--format",
      "json",
      "--params",
      "name=hello world",
      "--params",
      "pattern=$(touch pwned) ; rm -rf *",
      "--params",
      "glob=*",
      "--baseline",
      "baseline with spaces",
      "--changed-since",
      "origin/main~1",
      "--group-by",
      "directory",
    ]);
    // Nothing was executed and nothing was glob-expanded.
    expect(result.sideEffects).toEqual(["glob-target"]);
  });

  it("splits the raw command escape hatch without shell evaluation", () => {
    const result = runCodemapStep({
      MODE: "command",
      COMMAND: "query --recipe churn\n--params $(touch pwned) --params *",
    });

    expect(result.status).toBe(0);
    expect(result.argv).toEqual([
      "query",
      "--recipe",
      "churn",
      "--params",
      "$(touch",
      "pwned)",
      "--params",
      "*",
    ]);
    expect(result.sideEffects).toEqual(["glob-target"]);
  });

  it("falls back to github.base_ref when audit-base is empty", () => {
    const result = runCodemapStep({
      MODE: "audit",
      FORMAT: "sarif",
      BASE_REF: "main",
    });

    expect(result.status).toBe(0);
    expect(result.argv).toEqual([
      "audit",
      "--base",
      "main",
      "--format",
      "sarif",
    ]);
  });

  it("prefers an explicit audit-base over github.base_ref", () => {
    const result = runCodemapStep({
      MODE: "audit",
      FORMAT: "sarif",
      AUDIT_BASE: "origin/release branch",
      BASE_REF: "main",
    });

    expect(result.status).toBe(0);
    expect(result.argv).toEqual([
      "audit",
      "--base",
      "origin/release branch",
      "--format",
      "sarif",
    ]);
  });

  it("propagates the codemap exit code under fail-on: any", () => {
    const result = runCodemapStep({
      MODE: "audit",
      FORMAT: "json",
      BASE_REF: "main",
      // Stub EXEC is not a codemap CLI; forcing a missing stub fails the run.
      EXEC: join(workRoot, "missing-exec"),
      FAIL_ON: "any",
    });

    expect(result.status).not.toBe(0);
  });
});
