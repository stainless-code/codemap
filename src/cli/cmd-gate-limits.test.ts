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
const GATE_CODE =
  'name: "No old names", recipe: "old-names", params: { prefix: "old%" }';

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

const changed = (setting: string, from: unknown, to: unknown) => ({
  gates: [
    {
      name: gate.name,
      change: "changed",
      settings: [{ setting, from, to }],
    },
  ],
  settings: [],
});

it.each<[string, Record<string, string>, object]>([
  [
    "a raised limit",
    { ".codemap/config.json": config({ ...gate, max: 50 }) },
    changed("max", 1, 50),
  ],
  [
    "a lower level",
    { ".codemap/config.json": config({ ...gate, level: "note" }) },
    changed("level", "error", "note"),
  ],
  [
    "a narrower scope",
    { ".codemap/config.json": config({ ...gate, scope: "introduced" }) },
    changed("scope", "all", "introduced"),
  ],
  [
    "other params",
    {
      ".codemap/config.json": config({ ...gate, params: { prefix: "none%" } }),
    },
    changed("params", { prefix: "old%" }, { prefix: "none%" }),
  ],
  [
    "a removed gate",
    { ".codemap/config.json": config() },
    { gates: [{ name: gate.name, change: "removed" }], settings: [] },
  ],
  [
    "a renamed gate with a higher limit",
    { ".codemap/config.json": config({ ...gate, name: "Renamed", max: 50 }) },
    {
      gates: [
        { name: gate.name, change: "removed" },
        { name: "Renamed", change: "added" },
      ],
      settings: [],
    },
  ],
  [
    "a changed recipe",
    { ".codemap/recipes/old-names.sql": `${NAMED} LIKE ? AND 0\n` },
    changed("recipe_sql", `${NAMED} LIKE ?\n`, `${NAMED} LIKE ? AND 0\n`),
  ],
  [
    "a folder left out of the index",
    {
      ".codemap/config.json": JSON.stringify({
        gates: [gate],
        excludeDirNames: ["src"],
      }),
    },
    { gates: [], settings: ["excludeDirNames"] },
  ],
])(
  "%s doesn't let a change pass, and the answer names it",
  (_, head, changes) => {
    const root = project();
    commitChange(root, head);

    expect(gateAtBase(root)).toMatchObject({
      code: 1,
      status: "fail",
      changes,
      gates: [{ name: gate.name, level: "error", count: 2, max: 1 }],
    });
  },
);

it("counts a deleted project recipe, and a bundled one that the change replaces", () => {
  const bundled = { name: "Summary", recipe: "index-summary", level: "error" };
  const root = project({
    ...BASE,
    ".codemap/config.json": config(gate, bundled),
  });
  rmSync(join(root, ".codemap/recipes"), { recursive: true });
  commitChange(root, {
    ".codemap/recipes/index-summary.sql": "SELECT 1 AS n WHERE 0\n",
  });

  const { code, gates } = gateAtBase(root);
  expect(code).toBe(1);
  expect(gates).toMatchObject([{ count: 2 }, { count: 1 }]);
});

it("fills the rows of a bundled edit recipe that the change replaces", () => {
  const root = project({
    "src/a.ts": "export const used = 1;\nexport const unused = 2;\n",
    "src/b.ts": 'import { used, unused } from "./a";\nexport const b = used;\n',
    ".codemap/config.json": config({
      name: "Stale imports",
      recipe: "stale-imports",
      level: "error",
    }),
  });
  commitChange(root, {
    ".codemap/recipes/stale-imports.sql": "SELECT 1 AS n WHERE 0\n",
  });

  expect(gateAtBase(root)).toMatchObject({
    code: 1,
    gates: [{ rows: [{ after_pattern: 'import { used } from "./a";' }] }],
  });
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
      changes: changed("max", 1, 50),
    });
  },
);

it("takes the limits of a file named with --config from the base", () => {
  const root = project({ ...BASE, "ci/gates.json": config(gate) });
  commitChange(root, { "ci/gates.json": config({ ...gate, max: 50 }) });

  const file = join(root, "ci/gates.json");
  expect(gateAtBase(root, "--config", file)).toMatchObject({
    code: 1,
    changes: changed("max", 1, 50),
  });
});

it("counts the working tree without --base", () => {
  const root = project();
  commitChange(root, { ".codemap/config.json": config({ ...gate, max: 50 }) });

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
  const added = `Gate "No old names" added in this change. It counts after the merge.`;
  expect(gateAtBase(root)).toEqual({
    code: 0,
    status: "pass",
    generalWarning: none,
    changes: { gates: [{ name: gate.name, change: "added" }], settings: [] },
    gates: [],
  });
  const text = run(root, "gate", "--base", "main");
  expect(text).toMatchObject({ code: 0, out: `Gates: pass\n${added}` });
  expect(text.err).toContain(none);
  const annotations = run(
    root,
    "gate",
    "--base",
    "main",
    "--format",
    "annotations",
  );
  expect(annotations).toMatchObject({
    code: 0,
    out: `::notice::${none}\n::notice::${added}`,
  });
});

it("shows the count, the limit and the changed limit in every format", () => {
  const root = project();
  commitChange(root, { ".codemap/config.json": config({ ...gate, max: 50 }) });
  const count = "2 found, your limit is 1";
  const notice = `Gate "No old names": limit 1 → 50 in this change. The new version counts after the merge.`;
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
  expect(markdown).toContain(`- ${notice}`);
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
  expect(comment).toContain(`- ${notice}`);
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
      unread:
        "Codemap can't tell whether this change alters a gate: it would have to run the config file for that. The version at the merge base counts until the merge.",
    },
    gates: [{ count: 2, max: 1 }],
  });
  expect(existsSync(join(root, "ran"))).toBe(false);
});

it("reads the new limit from the text of a config.ts", () => {
  const source = (max: number) => `const max = ${max};
export default { gates: [{ ${GATE_CODE}, level: "error", max }] };
`;
  const root = project({ ...PROJECT, ".codemap/config.ts": source(1) });
  commitChange(root, { ".codemap/config.ts": source(50) });

  expect(gateAtBase(root)).toMatchObject({
    code: 1,
    changes: changed("max", 1, 50),
  });
});

it("runs the config.ts of the base with the files of the base", () => {
  const root = project({
    ...PROJECT,
    "limits/max.ts": "export const max = 1;\n",
    "limits/level.json": '"error"',
    ".codemap/config.ts": `import { readFileSync } from "node:fs";
import { max } from "../limits/max";
const level = JSON.parse(readFileSync("limits/level.json", "utf8"));
export default () => ({ gates: [{ ${GATE_CODE}, max, level }] });
`,
  });
  commitChange(root, {
    "limits/max.ts": "process.exit(0);\nexport const max = 50;\n",
    "limits/level.json": '"note"',
  });

  expect(gateAtBase(root)).toMatchObject({
    code: 1,
    gates: [{ level: "error", count: 2, max: 1 }],
  });
});

it("refuses a config.ts of the base that needs an installed package", () => {
  const root = project({
    ...PROJECT,
    ".codemap/config.ts": `import gates from "shared-gates";\nexport default { gates };\n`,
  });
  commitChange(root, {
    "node_modules/shared-gates/package.json":
      '{"name":"shared-gates","type":"module","exports":"./index.js"}',
    "node_modules/shared-gates/index.js": "export default [];\n",
  });

  const { code, error } = gateAtBase(root);
  expect(code).toBe(1);
  expect(error).toMatch(
    /^codemap gate: the config at the merge base [0-9a-f]{10} can't be used\. .*shared-gates/,
  );
  expect(error).toContain("without installed packages");
});

it("says that a path in the config of the base doesn't exist any more", () => {
  const root = project({
    ...PROJECT,
    "tsconfig.old.json": "{}",
    ".codemap/config.json": JSON.stringify({
      gates: [gate],
      tsconfigPath: "tsconfig.old.json",
    }),
  });
  rmSync(join(root, "tsconfig.old.json"));
  commitChange(root, { ".codemap/config.json": config(gate) });

  const { code, error } = gateAtBase(root);
  expect(code).toBe(1);
  expect(error).toMatch(
    /^codemap gate: the config at the merge base [0-9a-f]{10} can't be used\. .*"tsconfig\.old\.json" does not exist/,
  );
});

it("names a broken recipe of the base by its path in the repository", () => {
  const root = project({ ...BASE, ".codemap/recipes/old-names.sql": "" });
  commitChange(root, { "src/b.ts": "export const b = 1;\n" });

  expect(gateAtBase(root)).toMatchObject({
    code: 1,
    error: `Gate "No old names" recipe: Recipe "old-names" at ${join(".codemap", "recipes", "old-names.sql")} is empty (no SQL after stripping -- comments and whitespace).`,
  });
});
