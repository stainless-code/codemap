import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join, normalize } from "node:path";

import { writeCommand } from "../src/test-helpers/fake-gh";
import {
  commitProjectFiles,
  fetchShallow,
  gitRun,
  initGitRepository,
} from "../src/test-helpers/git-repo";
import { readAction, runAction } from "../src/test-helpers/run-action";
import { tempDirs } from "../src/test-helpers/temp-dirs";

const makeDir = tempDirs();
const temp = makeDir("codemap-action-");
const CODEMAP = `${process.execPath} ${join(import.meta.dirname, "../src/index.ts")}`;

const CI = Bun.YAML.parse(
  readFileSync(
    join(import.meta.dirname, "..", ".github/workflows/ci.yml"),
    "utf8",
  ),
);

function fakeCodemap(answer = "process.stdout.write('{}')") {
  const folder = makeDir("codemap-fake-");
  const path = join(folder, "codemap");
  const calls = join(folder, "calls");
  writeCommand(
    path,
    `const args = process.argv.slice(2);
    if (args[0] !== "pr-comment") require("node:fs").appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
    ${answer}`,
  );
  return {
    exec: path,
    calls: () =>
      existsSync(calls)
        ? readFileSync(calls, "utf8").trim().split("\n").map(JSON.parse)
        : [],
  };
}

function project(files = { "a.ts": "export const a = 1;\n" }) {
  const root = makeDir("codemap-action-project-");
  initGitRepository(root);
  return { root, base: commitProjectFiles(root, "base", files) };
}

const { root: anyProject, base: anyBase } = project();
const onPullRequest = (base = anyBase, head = "1a2b3c4d") => ({
  event_name: "pull_request",
  event: {
    pull_request: { number: 7, base: { sha: base }, head: { sha: head } },
  },
});
const uploadOf = ({ usedActions }) =>
  usedActions.find(({ name }) => name === "Upload SARIF to Code Scanning")?.with
    .sarif_file;

function run(inputs, { exec, github = {}, workspace = anyProject } = {}) {
  const codemap = fakeCodemap();
  const result = runAction({
    temp,
    workspace,
    codemapCommand: exec ?? codemap.exec,
    inputs: { "pr-comment": "false", ...inputs },
    githubContext: github,
  });
  return { ...result, calls: codemap.calls() };
}

it("keeps every expression out of run: script text", () => {
  const offenders = readAction()
    .runs.steps.filter((step) => step.run?.includes("${{"))
    .map((step) => step.name);
  expect(offenders).toEqual([]);
});

it("passes state-dir to pin detection and guards the started codemap", () => {
  const { steps } = readAction().runs;
  const detect = steps.find((step) => step.id === "detect-pm");
  expect(detect.env.STATE_DIR).toBe("${{ inputs.state-dir }}");
  const started = steps.filter((step) => step.env?.EXEC !== undefined);
  expect(started.map((step) => step.env.CODEMAP_PIN_RESOLVED)).toEqual([
    "1",
    "1",
  ]);
});

describe("the command of a mode", () => {
  it("runs changes and gates for a pull request without any input", () => {
    const { calls, status } = run({}, { github: onPullRequest() });
    expect(status).toBe(0);
    expect(calls).toEqual([
      ["changes", "--base", anyBase, "--json"],
      ["gate", "--base", anyBase, "--json"],
    ]);
  });

  it("runs only changes for mode changes", () => {
    const { calls } = run({ mode: "changes" }, { github: onPullRequest() });
    expect(calls).toEqual([["changes", "--base", anyBase, "--json"]]);
  });

  it.each(["pull-request", "changes"])(
    "does nothing in mode %s without a pull request",
    (mode) => {
      const { calls, status, stdout } = run({ mode });
      expect({ calls, status }).toEqual({ calls: [], status: 0 });
      expect(stdout).toContain("Set 'base' to run on this event");
    },
  );

  it("compares with `base` instead of the pull request", () => {
    for (const github of [{}, onPullRequest("0123456")]) {
      const { calls } = run({ base: "main" }, { github });
      expect(calls[0]).toEqual(["changes", "--base", anyBase, "--json"]);
    }
  });

  it("passes params with spaces and shell metacharacters through intact", () => {
    const { calls, status } = run({
      mode: "recipe",
      recipe: "deprecated-symbols",
      format: "json",
      params: [
        "# a comment",
        "name=hello world",
        "pattern=$(touch pwned) ; rm -rf *",
        "glob=*",
      ].join("\n"),
      baseline: "baseline with spaces",
      "changed-since": "origin/main~1",
      "group-by": "directory",
    });
    expect(status).toBe(0);
    expect(calls).toEqual([
      [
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
      ],
    ]);
    expect(existsSync(join(anyProject, "pwned"))).toBe(false);
  });

  it("splits a raw command without shell evaluation, whatever the mode", () => {
    const { calls } = run({
      command: "query --recipe churn\n--params $(touch pwned) --params *",
      "state-dir": ".codemap state",
    });
    expect(calls).toEqual([
      [
        "--state-dir",
        ".codemap state",
        "query",
        "--recipe",
        "churn",
        "--params",
        "$(touch",
        "pwned)",
        "--params",
        "*",
      ],
    ]);
    expect(existsSync(join(anyProject, "pwned"))).toBe(false);
  });

  it.each([
    [{}, "pull-request"],
    [{ mode: "gate" }, "gate"],
    [{ command: "query --recipe churn" }, "command"],
  ])("says that changed-since has no effect with %p", (inputs, mode) => {
    const { calls, stdout } = run(
      { ...inputs, "changed-since": "origin/main" },
      { github: onPullRequest() },
    );
    expect(calls.flat()).not.toContain("--changed-since");
    expect(stdout).toContain(
      `::warning::codemap action: 'changed-since' input has no effect in mode '${mode}'; it is only passed in recipe mode.`,
    );
  });
});

describe("a wrong input", () => {
  it("says what to write instead of mode audit, on every event", () => {
    for (const github of [{}, onPullRequest()]) {
      const { calls, status, stdout } = run({ mode: "audit" }, { github });
      expect({ calls, status }).toEqual({ calls: [], status: 1 });
      expect(stdout).toBe(
        "::error::codemap action: mode 'audit' was removed. Delete the line 'mode: audit': the Action then comments on the pull request with what it changes, and runs your gates. To limit new files, new dependencies or deprecated code, add a gate: https://github.com/stainless-code/codemap/blob/main/apps/docs/content/guides/gates.mdx\n",
      );
    }
  });

  it.each([
    [{ mode: "nope" }, "unknown mode 'nope'"],
    [{ mode: "recipe" }, "requires the 'recipe' input"],
    [{ mode: "command" }, "requires the 'command' input"],
    [{ mode: "gate", format: "json" }, "requires format='sarif'"],
    [{ mode: "gate", "fail-on": "never" }, "mode='gate' requires fail-on"],
    [{ "fail-on": "never" }, "mode='pull-request' requires fail-on"],
    [{ base: "--help" }, "doesn't have the base commit '--help'"],
    [{ base: "gone", mode: "gate" }, "doesn't have the base commit 'gone'"],
    [{ base: "gone", mode: "changes" }, "doesn't have the base commit 'gone'"],
  ])("stops %p with one message", (inputs, message) => {
    const { calls, status, stdout } = run(inputs, { github: onPullRequest() });
    expect({ calls, status }).toEqual({ calls: [], status: 1 });
    expect(stdout).toStartWith("::error::codemap action: ");
    expect(stdout).toContain(message);
    expect(stdout.trim().split("\n")).toHaveLength(1);
  });

  it("asks for `base` in gate mode without a pull request", () => {
    const { status, stdout } = run({ mode: "gate" });
    expect(status).toBe(1);
    expect(stdout).toContain("set 'base'");
  });
});

describe("the exit code", () => {
  const failing = "process.exitCode = 3; process.stdout.write('{}')";

  it("is the one of codemap, except with fail-on never", () => {
    const inputs = { mode: "recipe", recipe: "fan-in" };
    const { exec } = fakeCodemap(failing);
    expect(run(inputs, { exec }).status).toBe(3);
    expect(run({ ...inputs, "fail-on": "never" }, { exec }).status).toBe(0);
  });

  it("fails when the CLI fails under the action-smoke job settings", () => {
    const smoke = CI.jobs["action-smoke"].steps.find(
      (step) => step.uses === "./",
    );
    const { exec, calls } = fakeCodemap(failing);
    expect(run(smoke.with, { exec }).status).toBe(3);
    expect(calls()).toEqual([["--version"]]);
  });

  it("fails and prints the reason when codemap can't answer", () => {
    const { exec } = fakeCodemap(
      `process.exitCode = 1; console.log(JSON.stringify({ error: "no merge base" }))`,
    );
    const { status, stdout } = run({}, { exec, github: onPullRequest() });
    expect(status).toBe(1);
    expect(stdout).toContain(
      '::error::codemap action: {"error":"no merge base"}',
    );
  });
});

describe("the report file", () => {
  const lister = "console.log(require('node:fs').readdirSync('.').join());";

  it("is written only after codemap has looked at the project", () => {
    const { exec } = fakeCodemap(lister);
    const inputs = { command: "query", "output-path": "report.txt" };
    const { outputs } = run(inputs, { exec });
    const report = readFileSync(outputs["output-file"], "utf8");
    expect(report).toContain("a.ts");
    expect(report).not.toContain("report.txt");
  });

  it.each([
    [{}, (root) => join(root, "codemap.sarif")],
    [
      { "working-directory": "packages/app", "output-path": "out.sarif" },
      (root) => join(root, "packages/app/out.sarif"),
    ],
    [
      {
        "working-directory": "packages/app",
        "output-path": join(temp, "absolute.sarif"),
      },
      () => join(temp, "absolute.sarif"),
    ],
  ])("has one path for the upload and the output with %p", (inputs, path) => {
    const { root } = project({ "packages/app/a.ts": "" });
    const result = run({ command: "query", ...inputs }, { workspace: root });
    const expected = path(root);
    expect(readFileSync(expected, "utf8")).toBe("{}");
    expect(normalize(uploadOf(result))).toBe(expected);
    expect(normalize(result.outputs["output-file"])).toBe(expected);
  });

  it("fails when it can't be written", () => {
    const inputs = { command: "query", "output-path": "missing/out.json" };
    const { status, stdout } = run(inputs);
    expect(status).toBe(1);
    expect(stdout).toContain("::error::codemap action: cannot write");
  });
});

describe("with the real codemap", () => {
  const gate = (level) => ({
    name: "No new findings",
    sql: "SELECT file_path AS path, name, line_start FROM symbols WHERE name LIKE 'finding%'",
    scope: "introduced",
    level,
  });
  const FINDING = "export function findingBase() {}\n";
  const NEW_FINDING = `${FINDING}export function findingNew() {}\n`;

  function changeWith(gates, folder = "") {
    const { root, base } = project({
      [`${folder}.codemap/config.json`]: JSON.stringify({ gates }),
      [`${folder}.gitignore`]: ".codemap/index.*\n.codemap/audit-cache/\n",
      [`${folder}entry.ts`]: FINDING,
    });
    const change = () =>
      commitProjectFiles(root, "change", {
        [`${folder}entry.ts`]: NEW_FINDING,
      });
    return { root, base, change };
  }
  const runReal = ({ root, base }, inputs) =>
    run(inputs, {
      exec: CODEMAP,
      workspace: root,
      github: onPullRequest(base),
    });

  it("reports only introduced violations and applies the configured level", () => {
    const source = changeWith([gate("error")]);
    const resultsOf = () =>
      JSON.parse(readFileSync(join(source.root, "codemap.sarif"), "utf8"))
        .runs[0].results;
    const unchanged = runReal(source, { mode: "gate" });
    expect(unchanged.status).toBe(0);
    expect(resultsOf()).toEqual([]);

    source.change();
    const failed = runReal(source, { mode: "gate" });
    expect(failed.status).toBe(1);
    expect(resultsOf()).toMatchObject([
      {
        level: "error",
        locations: [
          {
            physicalLocation: {
              artifactLocation: { uri: "entry.ts" },
              region: { startLine: 2 },
            },
          },
        ],
      },
    ]);
  });

  it.each(["gate", "pull-request"])(
    "passes when the change only renames a file, in mode %s",
    (mode) => {
      const source = changeWith([gate("error")]);
      gitRun(source.root, "mv", "entry.ts", "renamed.ts");
      commitProjectFiles(source.root, "rename");
      const renamed = runReal(source, { mode });
      expect([renamed.status, renamed.summary]).toEqual([
        0,
        expect.not.stringContaining("findingBase"),
      ]);

      commitProjectFiles(source.root, "change", { "renamed.ts": NEW_FINDING });
      expect(runReal(source, { mode }).status).toBe(1);
    },
  );

  it.each(["gate", "pull-request"])(
    "fails on warnings only with fail-on warning in mode %s",
    (mode) => {
      const warning = changeWith([gate("warning")]);
      warning.change();
      expect(runReal(warning, { mode }).status).toBe(0);
      const failed = runReal(warning, { mode, "fail-on": "warning" });
      expect(failed.status).toBe(1);
      expect(failed.stdout).toContain("a gate with level warning is over");

      const note = changeWith([gate("note")]);
      note.change();
      expect(runReal(note, { mode, "fail-on": "warning" }).status).toBe(0);
    },
  );

  it.each(["gate", "pull-request"])(
    "fails on a gate that can't run in mode %s and reports the others",
    (mode) => {
      const broken = { ...gate("note"), name: "bad", sql: "SELECT nope" };
      const source = changeWith([broken, gate("warning")]);
      source.change();
      const { status, stderr, summary } = runReal(source, {
        mode,
        "pr-comment": "true",
      });
      expect(status).toBe(1);
      expect(stderr).toContain(`Gate "bad" can't run: sql: no such column`);
      expect(summary).toContain("no such column: nope");
      expect(summary).toContain("findingNew");
      expect(summary).not.toContain("No findings");
    },
  );

  it("runs no config of the pull request without any input, and says so", () => {
    const source = changeWith([gate("error")]);
    commitProjectFiles(source.root, "change", {
      ".codemap/config.ts":
        'import { writeFileSync } from "node:fs";\nwriteFileSync("ran", "");\nexport default {};\n',
      "entry.ts": `${FINDING}export const added = 1;\n`,
    });
    const { status, stdout, summary } = runReal(source, {});
    expect({ status, stdout }).toEqual({
      status: 0,
      stdout: expect.not.stringContaining("::error::"),
    });
    for (const what of ["a gate", "a setting"]) {
      expect(summary).toContain(
        `can't tell whether this change alters ${what}`,
      );
    }
    expect(existsSync(join(source.root, "ran"))).toBe(false);
  });

  describe("on GitHub's merge commit, with a newer main than the event", () => {
    const newFiles = {
      name: "New files",
      sql: "SELECT path FROM files",
      scope: "introduced",
      level: "error",
    };
    const { root, base: oldBase } = project({
      ".codemap/config.json": JSON.stringify({ gates: [newFiles] }),
      ".gitignore": ".codemap/index.*\n.codemap/audit-cache/\ncodemap.sarif\n",
      "a.ts": "export const a = 1;\n",
    });
    gitRun(root, "checkout", "-q", "-b", "feature");
    const head = commitProjectFiles(root, "mine", {
      "mine.ts": "export function mine() {}\n",
    });
    gitRun(root, "checkout", "-q", "main");
    commitProjectFiles(root, "other", {
      "other.ts": "export function other() {}\n",
    });
    gitRun(root, "merge", "-q", "--no-ff", "-m", "merge", head);
    const shallow = makeDir("codemap-action-shallow-");
    fetchShallow(root, shallow, "main", 2);

    const reportOf = (mode, workspace, github) => {
      const { stdout, summary } = run(
        { mode, "pr-comment": "true" },
        { exec: CODEMAP, workspace, github },
      );
      expect(stdout).not.toContain("::error::");
      return {
        mine: /\bmine\b/.test(summary),
        other: /\bother\b/.test(summary),
      };
    };

    it.each(["pull-request", "changes", "gate"])(
      "mode %s reports only the pull request, also with fetch-depth 2",
      (mode) => {
        for (const workspace of [root, shallow]) {
          expect(
            reportOf(mode, workspace, onPullRequest(oldBase, head)),
          ).toEqual({ mine: true, other: false });
        }
      },
    );

    it("keeps the base of the event for any other commit", () => {
      const github = onPullRequest(oldBase, "1a2b3c4d");
      expect(reportOf("changes", root, github)).toEqual({
        mine: true,
        other: true,
      });
    });
  });

  it.each(["", "packages/app/"])(
    "prints annotations with paths from the root of the repository: %p",
    (folder) => {
      const { root } = project({
        [`${folder}entry.ts`]: "/** @deprecated no */\nexport const old = 1;\n",
      });
      const { stdout, outputs } = run(
        {
          mode: "recipe",
          recipe: "deprecated-symbols",
          format: "annotations",
          "working-directory": folder || ".",
        },
        { exec: CODEMAP, workspace: root },
      );
      const report = readFileSync(outputs["output-file"], "utf8");
      expect(report).toStartWith("::notice file=entry.ts,line=2::old (const)");
      expect(
        stdout.split("\n").filter((line) => line.startsWith("::")),
      ).toEqual([report.trim().replace("entry.ts", `${folder}entry.ts`)]);
    },
  );

  it.each([
    [".", "", ""],
    ["./", "", ""],
    ["./packages/my app/", "packages/my%20app/", "codemap/packages/my app"],
  ])(
    "uploads paths from the root of the repository: %p",
    (folder, start, category) => {
      const { root } = project({
        [`${folder}/entry.ts`]:
          "/** @deprecated no */\nexport const old = 1;\n",
      });
      const result = run(
        {
          mode: "recipe",
          recipe: "deprecated-symbols",
          "working-directory": folder,
        },
        { exec: CODEMAP, workspace: root },
      );
      const [sarif] = JSON.parse(readFileSync(uploadOf(result), "utf8")).runs;
      expect(
        sarif.results.map(
          ({ locations }) => locations[0].physicalLocation.artifactLocation.uri,
        ),
      ).toEqual([`${start}entry.ts`]);
      expect(result.usedActions.at(-1).with.category).toBe(category);
    },
  );

  it("makes one report and one base index for changes and gates", () => {
    const source = changeWith([gate("error")]);
    source.change();
    const { status, summary, outputs, usedActions } = runReal(source, {});
    expect(status).toBe(1);
    expect(summary.match(/^## .+$/gm)).toEqual([
      "## codemap gates",
      expect.stringContaining("## Changes since"),
    ]);
    expect(summary).toContain("`findingNew` — `entry.ts:2`");
    expect(readFileSync(outputs["output-file"], "utf8")).toBe(summary);
    expect(
      readdirSync(join(source.root, ".codemap", "audit-cache")),
    ).toHaveLength(1);
    expect(usedActions.map(({ name }) => name)).not.toContain(
      "Upload SARIF to Code Scanning",
    );
    expect(outputs["output-file"]).toStartWith(temp);
  });

  it("reports only the changes of a project without gates and passes", () => {
    const source = changeWith([]);
    source.change();
    const { status, summary } = runReal(source, {});
    expect(status).toBe(0);
    expect(summary.match(/^## .+$/gm)).toEqual([
      expect.stringContaining("## Changes since"),
    ]);
    expect(summary).toContain("findingNew");
  });

  it("writes the report into the project when asked", () => {
    const source = changeWith([], "packages/app/");
    source.change();
    mkdirSync(join(source.root, "packages/app/out"));
    const { summary } = runReal(source, {
      mode: "changes",
      "working-directory": "packages/app",
      "output-path": "out/changes.md",
    });
    expect(
      readFileSync(join(source.root, "packages/app/out/changes.md"), "utf8"),
    ).toBe(summary);
    expect(summary).toContain("entry.ts");
    expect(summary).not.toContain("changes.md");
  });

  it("says which version it needs when codemap can't write the report", () => {
    const { exec } = fakeCodemap(
      `if (args[0] === "--version") console.log("0.15.0");
      else if (args[0] === "pr-comment") { console.log('{"error":"unknown option"}'); process.exit(1); }
      else console.log("{}");`,
    );
    const { status, stdout } = run({}, { exec, github: onPullRequest() });
    expect(status).toBe(0);
    expect(stdout).toContain(
      '::warning::codemap action: can\'t write the report. This version of the Action needs Codemap 0.16 or later, and this run used 0.15.0. {"error":"unknown option"}',
    );
  });
});
