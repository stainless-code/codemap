import { expect, it } from "bun:test";
import {
  existsSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import {
  commitProjectFiles,
  gitRun,
  initGitRepository,
} from "../test-helpers/git-repo";
import { tempDirs } from "../test-helpers/temp-dirs";

const makeDir = tempDirs();
const CLI = join(import.meta.dir, "..", "index.ts");

const NAMED = "SELECT name, file_path, line_start FROM symbols WHERE name";
const gate = {
  name: "No old names",
  recipe: "old-names",
  params: { prefix: "old%" },
  level: "error",
  max: 1,
};
const config = (...gates: object[]) => JSON.stringify({ gates });

const PROJECT = {
  "src/a.ts": "export const oldOne = 1;\nexport const oldTwo = 2;\n",
  ".codemap/recipes/old-names.sql": `${NAMED} LIKE ?\n`,
  ".codemap/recipes/old-names.md":
    "---\nparams:\n  - name: prefix\n    type: string\n    required: true\n---\nOld names.\n",
};
const BASE = { ...PROJECT, ".codemap/config.json": config(gate) };

function project(base: Record<string, string> = BASE): string {
  const root = makeDir("codemap-gate-limits-");
  initGitRepository(root);
  commitProjectFiles(root, "base", base);
  return root;
}

function commitChange(root: string, files?: Record<string, string>): void {
  gitRun(root, "switch", "-q", "-c", "change");
  commitProjectFiles(root, "head", files);
}

function run(root: string, ...args: string[]) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(
    [process.execPath, CLI, "--root", root, ...args],
    { cwd: root, env: { ...process.env } },
  );
  return {
    code: exitCode,
    out: stdout.toString().trimEnd(),
    err: stderr.toString().trimEnd(),
  };
}

function gateAtBase(root: string, ...args: string[]) {
  const result = run(root, ...args, "gate", "--base", "main", "--json");
  return { code: result.code, ...JSON.parse(result.out) };
}

type Files = Record<string, string | null>;
interface Setup {
  base?: Record<string, string>;
  args?: string[];
}

const CONFIG = ".codemap/config.json";
const CODE = ".codemap/config.ts";
const SQL = ".codemap/recipes/old-names.sql";
const name = gate.name;
const raised = { ...gate, max: 50 };
const failure = {
  code: 1,
  status: "fail",
  gates: [{ name, count: 2, max: 1 }],
};

const setting = (key: string, from: unknown, to: unknown, count = 2) => ({
  gates: [
    {
      change: "changed",
      settings: [{ setting: key, from, to }],
      after_merge: { count },
    },
  ],
});

function answerFor(head: Files, { base, args = [] }: Setup = {}) {
  const root = project(base);
  const files: Record<string, string> = { "head.txt": "" };
  for (const [file, text] of Object.entries(head)) {
    if (text === null) rmSync(join(root, file));
    else files[file] = text;
  }
  commitChange(root, files);
  return gateAtBase(root, ...args);
}

it.each<[string, Files, object, Setup?]>([
  ["a raised limit", { [CONFIG]: config(raised) }, setting("max", 1, 50)],
  [
    "a lower level",
    { [CONFIG]: config({ ...gate, level: "note" }) },
    setting("level", "error", "note"),
  ],
  [
    "a narrower scope",
    { [CONFIG]: config({ ...gate, scope: "introduced" }) },
    setting("scope", "all", "introduced", 0),
  ],
  [
    "other params",
    { [CONFIG]: config({ ...gate, params: { prefix: "no%" } }) },
    setting("params", { prefix: "old%" }, { prefix: "no%" }, 0),
  ],
  [
    "a removed gate",
    { [CONFIG]: config() },
    { gates: [{ name, change: "removed" }], settings: [] },
  ],
  [
    "a renamed gate",
    { [CONFIG]: config({ ...raised, name: "New" }) },
    { gates: [{ change: "removed" }, { name: "New", change: "added" }] },
  ],
  [
    "a changed recipe",
    { [SQL]: `${NAMED} LIKE ? AND 0\n` },
    { gates: [{ settings: [{ setting: "recipe_file" }] }] },
  ],
  [
    "a deleted recipe",
    { [SQL]: null },
    {
      gates: [
        { after_merge: { error: 'recipe: unknown recipe "old-names".' } },
      ],
    },
  ],
  [
    "a folder left out of the index",
    { [CONFIG]: JSON.stringify({ gates: [gate], excludeDirNames: ["src"] }) },
    { gates: [], settings: ["excludeDirNames"] },
  ],
  [
    "a raised limit in the file of --config",
    { "ci/gates.json": config(raised) },
    setting("max", 1, 50),
    {
      base: { ...PROJECT, "ci/gates.json": config(gate) },
      args: ["--config", "ci/gates.json"],
    },
  ],
  [
    "a raised limit in a config.ts",
    { [CODE]: `export default ${config(raised)}` },
    setting("max", 1, 50),
    { base: { ...PROJECT, [CODE]: `export default ${config(gate)}` } },
  ],
  [
    "a raised limit in a module and a file that the config.ts reads",
    { "max.ts": "process.exit(0);", "level.json": '"note"' },
    { unread: expect.any(String) },
    {
      base: {
        ...PROJECT,
        "max.ts": "export const max = 1;",
        "level.json": '"error"',
        [CODE]: `import { readFileSync } from "node:fs";
import { max } from "../max";
const level = JSON.parse(readFileSync("level.json", "utf8"));
export default () => ({ gates: [{ ...${JSON.stringify(gate)}, max, level }] });`,
      },
    },
  ],
])("%s doesn't let a change pass", (_, head, changes, ...[setup]) => {
  expect(answerFor(head, setup)).toMatchObject({ ...failure, changes });
});

const OUTSIDE = join(import.meta.dir, "outside.json");
const UNUSABLE =
  "^codemap gate: the config at the merge base [0-9a-f]{10} can't be used\\. ";

it.each<[string, Files, string, Setup?]>([
  [
    "a committed index",
    { ".codemap/index.db": "" },
    "Git tracks .*index\\.db\\.",
  ],
  [
    "a committed index of the base",
    { ".codemap/audit-cache/v1-abc/x": "" },
    "Git tracks .*audit-cache/",
  ],
  [
    "a committed index of the base in another state folder",
    { ".st/audit-cache/v1-abc/x": "", ".st/config.json": config(gate) },
    "Git tracks \\.st/audit-cache/",
    { args: ["--state-dir", ".st"] },
  ],
  [
    "a config file outside of the repository",
    {},
    `${UNUSABLE}The config file must be inside the repository, .*outside\\.json is outside of it\\. Name one inside with \`--config\``,
    { args: ["--config", OUTSIDE] },
  ],
  [
    "a state directory outside of the repository",
    {},
    `${UNUSABLE}The state directory must be inside the repository, .*outside\\.json is outside of it\\. Name one inside with \`--state-dir\``,
    { args: ["--state-dir", OUTSIDE] },
  ],
  [
    "a config.ts of the base that needs an installed package",
    {
      "node_modules/shared/package.json": '{"name":"shared","main":"i.js"}',
      "node_modules/shared/i.js": "module.exports = [];",
    },
    `${UNUSABLE}.*shared[^]*but no installed package\\.$`,
    {
      base: {
        [CODE]: `import gates from "shared"; export default { gates };`,
      },
    },
  ],
  [
    "a tsconfig of the base that is gone",
    { "old.json": null },
    `${UNUSABLE}.*"old\\.json" does not exist`,
    { base: { "old.json": "{}", [CONFIG]: '{ "tsconfigPath": "old.json" }' } },
  ],
  [
    "a gate of the change that can't be valid",
    { [CONFIG]: config({ name }) },
    `^Codemap config .*config\\.json: gates\\.0.*\\(gate "${name}"\\): `,
  ],
])("refuses %s", (_, head, reason, ...[setup]) => {
  const { code, error } = answerFor(head, setup);
  expect(code).toBe(1);
  expect(error).toMatch(new RegExp(reason));
});

it("fails a gate with a broken recipe of the base", () => {
  expect(answerFor({}, { base: { ...BASE, [SQL]: "" } })).toMatchObject({
    code: 1,
    status: "fail",
    gates: [
      {
        name,
        status: "fail",
        error: expect.stringMatching(/^recipe: .* at \.codemap.* is empty/),
      },
    ],
  });
});

it("tries new gates without counting them", () => {
  const within = { ...gate, max: 2 };
  const head = config(
    within,
    { name: "New", sql: `${NAMED} = 'oldOne'`, level: "error" },
    { name: "Blind", sql: "SELECT * FROM coverage", level: "error" },
  );
  const answer = answerFor(
    { [CONFIG]: head },
    { base: { ...BASE, [CONFIG]: config(within) } },
  );

  expect(answer).toMatchObject({ code: 0, status: "pass", gates: [{ name }] });
  expect(answer.changes.gates).toMatchObject([
    { name: "New", after_merge: { count: 1, max: 0 } },
    {
      name: "Blind",
      after_merge: { error: expect.stringMatching(/^sql: No coverage data/) },
    },
  ]);
});

it("fills the rows of a bundled edit recipe that the change replaces", () => {
  const stale = { name: "Stale", recipe: "unused-imports", level: "error" };
  const base = {
    "src/a.ts": "export const used = 1;\nexport const unused = 2;\n",
    "src/b.ts": 'import { used, unused } from "./a";\nexport const b = used;\n',
    [CONFIG]: config(stale),
  };
  const head = {
    ".codemap/recipes/unused-imports.sql": "SELECT 1 AS n WHERE 0",
  };

  expect(answerFor(head, { base }).gates[0].rows).toMatchObject([
    { after_pattern: 'import { used } from "./a";' },
  ]);
});

it("counts a gate of the base that has the old name of a recipe", () => {
  const base = {
    "src/a.ts": "export const used = 1;\nexport const unused = 2;\n",
    "src/b.ts": 'import { used, unused } from "./a";\nexport const b = used;\n',
    [CONFIG]: config({ name, recipe: "stale-imports", level: "error" }),
  };
  const renamed = config({ name, recipe: "unused-imports", level: "error" });

  expect(answerFor({ [CONFIG]: renamed }, { base })).toMatchObject({
    gates: [{ name, count: 1 }],
    changes: { gates: [] },
  });
  const replaced = {
    ...base,
    ".codemap/recipes/stale-imports.sql": "SELECT 1 AS n WHERE 0",
  };
  expect(answerFor({}, { base: replaced }).gates).toMatchObject([{ count: 0 }]);
});

it.skipIf(process.platform === "win32")(
  "reads the state directory of the base when the change turns it into a link",
  () => {
    const root = project();
    gitRun(root, "switch", "-q", "-c", "change");
    renameSync(join(root, ".codemap"), join(root, "moved"));
    symlinkSync("moved", join(root, ".codemap"), "junction");
    commitProjectFiles(root, "head", {
      "moved/config.json": config({ ...gate, max: 50 }),
    });

    expect(gateAtBase(root)).toMatchObject({
      code: 1,
      changes: setting("max", 1, 50),
    });
  },
);

it.skipIf(process.platform === "win32")(
  "refuses a config of the base that is a link out of it",
  () => {
    const root = project({ ...PROJECT, "gates.json": config(gate) });
    symlinkSync(join(root, "gates.json"), join(root, CONFIG));
    commitProjectFiles(root, "link");
    commitChange(root, { "gates.json": config(raised) });

    expect(gateAtBase(root).error).toMatch(
      new RegExp(`${UNUSABLE}.*config\\.json is a link that leads out`),
    );
  },
);

it("builds the index of a fresh checkout with autoIndex: false", () => {
  const base = JSON.stringify({ autoIndex: false, gates: [gate] });
  expect(answerFor({}, { base: { ...PROJECT, [CONFIG]: base } })).toMatchObject(
    failure,
  );
});

it("keeps the base index of other settings apart", () => {
  const introduced = {
    gates: [{ ...gate, scope: "introduced", max: 0 }],
  };
  const root = project({
    ...PROJECT,
    [CONFIG]: JSON.stringify(introduced),
    "ci.json": JSON.stringify({ ...introduced, include: ["src/none.ts"] }),
    "src/none.ts": "export const none = 1;",
  });
  commitChange(root, { "head.txt": "" });

  const other = gateAtBase(root, "--config", "ci.json");
  expect(other).toMatchObject({ code: 0, gates: [{ count: 0 }] });
  expect(gateAtBase(root)).toMatchObject({ code: 0, gates: [{ count: 0 }] });
});

it("counts the working tree without --base", () => {
  const root = project();
  commitChange(root, { [CONFIG]: config({ ...gate, max: 50 }) });

  const result = run(root, "gate", "--json");
  expect(result.code).toBe(0);
  const envelope = JSON.parse(result.out);
  expect(envelope).toMatchObject({ status: "pass", gates: [{ max: 50 }] });
  expect(envelope).not.toHaveProperty("changes");
});

it("passes the first change that adds gates and says when they count", () => {
  const root = project({ "src/a.ts": BASE["src/a.ts"] });
  commitChange(root, BASE);

  const sha = gitRun(root, "rev-parse", "main").slice(0, 10);
  const none = `No gates are configured at the merge base ${sha}, so nothing counted.`;
  const added = `Gate "No old names" added in this change. It counts after the merge: 2 found, limit 1.`;
  const args = ["gate", "--base", "main", "--format", "annotations"];
  expect(run(root, ...args)).toMatchObject({
    code: 0,
    out: `::notice::${none}\n::notice::${added}`,
  });
});

it("shows the count, the limit and the changed limit in every format", () => {
  const root = project();
  commitChange(root, { [CONFIG]: config({ ...gate, max: 50 }) });
  const count = "2 found, your limit is 1";
  const notice = `Gate "No old names": limit 1 → 50 in this change. It counts after the merge: 2 found, limit 50.`;
  const as = (format: string) =>
    run(root, "gate", "--base", "main", "--format", format).out;

  expect(run(root, "gate", "--base", "main").out).toBe(
    `Gates: fail\nfail  No old names (error)  ${count}\n${notice}`,
  );
  expect(as("annotations").split("\n").slice(0, 2)).toEqual([
    `::notice::${notice}`,
    `::error::No old names: ${count}`,
  ]);
  const markdown = as("markdown");
  expect(markdown).toContain(`- \`${notice}\``);
  expect(markdown).toContain(`fail (error): ${count}`);

  const sarif = as("sarif");
  const [sarifRun] = JSON.parse(sarif).runs;
  expect(sarifRun.tool.driver.rules).toMatchObject([
    {
      fullDescription: { text: `No old names: ${count}` },
      properties: { count: 2, max: 1 },
    },
  ]);
  expect(sarifRun.invocations).toEqual([
    {
      executionSuccessful: true,
      toolConfigurationNotifications: [
        { level: "note", message: { text: notice } },
      ],
    },
  ]);
  const file = join(root, "gate.sarif");
  writeFileSync(file, sarif);
  const comment = run(root, "pr-comment", file).out;
  expect(comment).toContain(`- \`${notice}\``);
  expect(comment).toContain(`No old names: ${count}`);
});

it("runs no code of the change, and says that it can't tell what it does", () => {
  const root = project();
  commitChange(root, {
    ".codemap/config.ts": `import { writeFileSync } from "node:fs";
writeFileSync("ran", "");
process.exit(0);
export default {};
`,
  });

  expect(gateAtBase(root)).toMatchObject({
    code: 1,
    changes: {
      unread: expect.stringMatching(
        /^Codemap can't tell whether this change alters a gate.* run the config file.* The version at the merge base counts until the merge\.$/,
      ),
    },
    gates: [{ count: 2, max: 1 }],
  });
  expect(existsSync(join(root, "ran"))).toBe(false);
});
