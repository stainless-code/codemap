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
const CI_YML = join(
  import.meta.dirname,
  "..",
  ".github",
  "workflows",
  "ci.yml",
);
const ACTION = Bun.YAML.parse(readFileSync(ACTION_YML, "utf8"));
const ACTION_INPUTS = ACTION.inputs ?? {};
const STEPS = ACTION.runs.steps;
const CI = Bun.YAML.parse(readFileSync(CI_YML, "utf8"));
const RUN_STEP = STEPS.find((step) => step.name === "Run codemap");

const SMOKE_STEP = CI.jobs["action-smoke"].steps.find(
  (step) => step.uses === "./",
);

const INPUT_TO_ENV = {
  mode: "MODE",
  recipe: "RECIPE",
  params: "PARAMS",
  baseline: "BASELINE",
  "audit-base": "AUDIT_BASE",
  "changed-since": "CHANGED_SINCE",
  "group-by": "GROUP_BY",
  command: "COMMAND",
  format: "FORMAT",
  "output-path": "OUTPUT_PATH",
  "fail-on": "FAIL_ON",
  "state-dir": "STATE_DIR",
};

/**
 * @returns {Record<string, string>}
 */
function smokeEnv() {
  if (!SMOKE_STEP) {
    throw new Error("ci.yml action-smoke job has no step with `uses: ./`");
  }
  /** @type {Record<string, string>} */
  const env = {};
  for (const [input, key] of Object.entries(INPUT_TO_ENV)) {
    env[key] = String(
      SMOKE_STEP.with?.[input] ?? ACTION_INPUTS[input]?.default ?? "",
    );
  }
  env.BASE_REF = "";
  return env;
}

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
  const report = join(dir, env.OUTPUT_PATH ?? "out.json");
  return {
    report: existsSync(report) ? readFileSync(report, "utf8") : undefined,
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

  it("passes state-dir to pin detection and guards the started codemap", () => {
    const detectStep = STEPS.find((step) => step.id === "detect-pm");
    expect(detectStep.env.STATE_DIR).toBe("${{ inputs.state-dir }}");
    expect(RUN_STEP.env.CODEMAP_PIN_RESOLVED).toBe("1");
    const postStep = STEPS.find(
      (step) => step.name === "Post PR summary comment",
    );
    expect(postStep.env.CODEMAP_PIN_RESOLVED).toBe("1");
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
    expect(result.sideEffects).toEqual(["glob-target"]);
  });

  it("skips comment lines in params", () => {
    const result = runCodemapStep({
      MODE: "recipe",
      RECIPE: "find-references",
      PARAMS: "# optional key=value lines\nname=foo",
    });

    expect(result.status).toBe(0);
    expect(result.argv).toEqual([
      "query",
      "--recipe",
      "find-references",
      "--format",
      "json",
      "--params",
      "name=foo",
    ]);
  });

  it("warns instead of passing changed-since in audit mode", () => {
    const result = runCodemapStep({
      MODE: "audit",
      FORMAT: "sarif",
      BASE_REF: "main",
      CHANGED_SINCE: "origin/main",
    });

    expect(result.status).toBe(0);
    expect(result.argv).toEqual([
      "audit",
      "--base",
      "main",
      "--format",
      "sarif",
    ]);
    expect(result.stdout).toContain(
      "::warning::codemap action: 'changed-since' input has no effect in mode 'audit'; it is only passed in recipe mode.",
    );
  });

  it("warns instead of passing changed-since with a raw command", () => {
    const result = runCodemapStep({
      MODE: "command",
      COMMAND: "query --recipe churn",
      CHANGED_SINCE: "origin/main",
    });

    expect(result.status).toBe(0);
    expect(result.argv).toEqual(["query", "--recipe", "churn"]);
    expect(result.stdout).toContain(
      "::warning::codemap action: 'changed-since' input is ignored because 'command' is set; it is only passed in recipe mode without a raw command.",
    );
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

  it("describes a pull request from its base commit in changes mode", () => {
    const result = runCodemapStep({
      MODE: "changes",
      FORMAT: "sarif",
      GROUP_BY: "owner",
      PR_BASE_SHA: "1a2b3c",
    });

    expect(result.status).toBe(0);
    expect(result.argv).toEqual(["changes", "--base", "1a2b3c"]);
  });

  it("writes the report only after codemap has looked at the project", () => {
    const lister = join(workRoot, "list-files");
    writeFileSync(lister, "#!/usr/bin/env bash\necho files:\nls\n", {
      mode: 0o755,
    });
    const result = runCodemapStep({
      MODE: "changes",
      PR_BASE_SHA: "abc",
      EXEC: lister,
      OUTPUT_PATH: "changes.md",
    });
    expect(result.status).toBe(0);
    expect(result.report).toStartWith("files:\n");
    expect(result.report).not.toContain("changes.md");
  });

  it("fails when it can't write the report", () => {
    const result = runCodemapStep({
      OUTPUT_PATH: "missing/changes.md",
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("::error::codemap action: cannot write");
  });

  it("posts the Markdown of changes mode as it is", () => {
    const step = STEPS.find((step) => step.name === "Post PR summary comment");
    const dir = join(workRoot, "comment");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "gh"), '#!/usr/bin/env bash\necho "$*"\ncat\n', {
      mode: 0o755,
    });
    writeFileSync(join(dir, "changes.md"), "## Changes since `main`\n");
    const result = spawnSync("bash", ["-e", "-c", step.run], {
      cwd: dir,
      encoding: "utf8",
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        EXEC: "false",
        MODE: "changes",
        COMMAND: "",
        OUTPUT_PATH: "changes.md",
        PR_NUMBER: "7",
      },
    });
    expect(result.stdout).toBe("pr comment 7 -F -\n## Changes since `main`\n");
  });

  it("propagates the codemap exit code under fail-on: any", () => {
    const result = runCodemapStep({
      MODE: "audit",
      FORMAT: "json",
      BASE_REF: "main",
      EXEC: join(workRoot, "missing-exec"),
      FAIL_ON: "any",
    });

    expect(result.status).not.toBe(0);
  });

  it("fails when the CLI fails under the action-smoke job settings", () => {
    // non-zero; derive the settings from ci.yml so that regression fails here.
    const result = runCodemapStep({
      ...smokeEnv(),
      EXEC: Bun.which("false") ?? "/bin/false",
    });

    expect(result.stdout).toContain("--version");
    expect(result.status).not.toBe(0);
  });
});

describe("action.yml gate mode", () => {
  it("requires a resolvable base before running codemap", () => {
    expect(RUN_STEP.env.PR_BASE_SHA).toBe(
      "${{ github.event.pull_request.base.sha }}",
    );
    const gateEnv = {
      MODE: "gate",
      FORMAT: "sarif",
      FAIL_ON: "error",
      EXEC: "false",
    };
    const missing = runCodemapStep(gateEnv);
    expect(missing.status).toBe(1);
    expect(missing.stdout).toContain("set 'gate-base'");

    const invalid = runCodemapStep({
      ...gateEnv,
      GATE_BASE: "--help",
    });
    expect(invalid.status).toBe(1);
    expect(invalid.stdout).toContain("cannot resolve the gate base commit");
  });

  it("reports only introduced violations and applies the configured level", () => {
    const dir = join(workRoot, "gate");
    mkdirSync(join(dir, ".codemap"), { recursive: true });
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
    );
    const git = (...args) => {
      const result = spawnSync(
        "git",
        [
          "-c",
          "user.name=Gate Fixture",
          "-c",
          "user.email=gate@example.com",
          "-c",
          "commit.gpgsign=false",
          ...args,
        ],
        { cwd: dir, encoding: "utf8", env },
      );
      if (result.status !== 0) throw new Error(result.stderr);
      return result.stdout.trim();
    };

    const configPath = join(dir, ".codemap", "config.json");
    let base;
    const commitBase = (level) => {
      writeFileSync(
        configPath,
        JSON.stringify({
          gates: [
            {
              name: "no new findings",
              sql: "SELECT file_path AS path, name, line_start FROM symbols WHERE name LIKE 'finding%'",
              scope: "introduced",
              level,
            },
          ],
        }),
      );
      writeFileSync(
        join(dir, "entry.ts"),
        "export function findingBase() {}\n",
      );
      git("add", "-f", "--", "entry.ts", ".codemap/config.json");
      git("commit", "-m", "base");
      base = git("rev-parse", "HEAD");
    };
    const commitFinding = () => {
      writeFileSync(
        join(dir, "entry.ts"),
        "export function findingBase() {}\nexport function findingNew() {}\n",
      );
      git("add", "--", "entry.ts");
      git("commit", "-m", "PR head");
    };
    git("init");
    commitBase("error");
    const entry = join(import.meta.dirname, "..", "src", "index.ts");
    const githubOutput = join(dir, "github-output");
    const run = (
      failOn = ACTION_INPUTS["fail-on"].default,
      baseEnv = { PR_BASE_SHA: base },
    ) => {
      writeFileSync(githubOutput, "");
      const result = spawnSync(
        "bash",
        ["-eo", "pipefail", "-c", RUN_STEP.run],
        {
          cwd: dir,
          encoding: "utf8",
          env: {
            ...env,
            EXEC: `${process.execPath} ${entry}`,
            MODE: "gate",
            FORMAT: ACTION_INPUTS.format.default,
            FAIL_ON: failOn,
            ...baseEnv,
            OUTPUT_PATH: "codemap.sarif",
            GITHUB_OUTPUT: githubOutput,
          },
        },
      );
      const output = readFileSync(join(dir, "codemap.sarif"), "utf8");
      if (!output) throw new Error(result.stderr || result.stdout);
      const sarif = JSON.parse(output);
      expect(sarif.version).toBe("2.1.0");
      expect(result.stdout).toContain(`gate --base ${base} --format sarif`);
      expect(readFileSync(githubOutput, "utf8")).toContain("sarif_ready=true");
      return { status: result.status, results: sarif.runs[0].results };
    };

    expect(run()).toEqual({ status: 0, results: [] });
    commitFinding();

    const failed = run();
    expect(failed.status).toBe(1);
    expect(failed.results).toHaveLength(1);
    expect(failed.results[0]).toMatchObject({
      level: "error",
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: "entry.ts" },
            region: { startLine: 2 },
          },
        },
      ],
    });

    commitBase("warning");
    commitFinding();
    const warned = run();
    expect(warned.status).toBe(0);
    expect(warned.results).toHaveLength(1);
    expect(warned.results[0].level).toBe("warning");
    expect(
      run("warning", { GATE_BASE: base, PR_BASE_SHA: "bad-ref" }).status,
    ).toBe(1);

    commitBase("note");
    commitFinding();
    expect(run("warning").status).toBe(0);
  });
});
