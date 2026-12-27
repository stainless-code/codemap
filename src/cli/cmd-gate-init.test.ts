import { describe, expect, it } from "bun:test";
import {
  existsSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

import { STARTER_GATES } from "../application/starter-gates";
import {
  commitProjectFiles,
  initGitRepository,
  writeProjectFiles,
} from "../test-helpers/git-repo";
import { tempDirs } from "../test-helpers/temp-dirs";
import { canCreateSymlinks } from "../test/symlink-capable";

const makeDir = tempDirs();
const repo = resolve(import.meta.dir, "../..");
const CONFIG = ".codemap/config.json";
const starterGates = STARTER_GATES.map(({ gate }) => gate);
const [first] = starterGates;
const HINT = "`codemap gate --init` shows gates to start with.";

type Files = Record<string, string>;

function project(files: Files = {}): string {
  const root = realpathSync(makeDir("codemap-gate-init-"));
  writeProjectFiles(root, { "src/a.ts": "export const a = 1;\n", ...files });
  return root;
}

function run(root: string, ...args: string[]) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(
    [process.execPath, join(repo, "src/index.ts"), "--root", root, ...args],
    { env: { ...process.env } },
  );
  return {
    code: exitCode,
    out: stdout.toString().trimEnd(),
    err: stderr.toString().trimEnd(),
  };
}

const init = (root: string, ...args: string[]) =>
  run(root, "gate", "--init", ...args);
const configOf = (root: string) => readFileSync(join(root, CONFIG), "utf8");

function written(root: string): string {
  const { code, err } = init(root, "--write");
  expect(err).toBe("");
  expect(code).toBe(0);
  return configOf(root);
}

describe("codemap gate --init", () => {
  it("prints each gate, what it asks and the JSON, and writes nothing", () => {
    const root = project();
    const { code, out, err } = init(root);
    expect({ code, err }).toEqual({ code: 0, err: "" });
    for (const { gate, asks } of STARTER_GATES) {
      expect(out).toContain(`${gate.name} (${gate.level}, ${gate.recipe})`);
      expect(out).toContain(asks);
    }
    expect(out).toContain(JSON.stringify({ gates: starterGates }, null, 2));
    expect(out).toContain("codemap gate --init --write");
    expect(existsSync(join(root, ".codemap"))).toBe(false);
  });

  it("gives the same as JSON", () => {
    const root = project();
    const answer = {
      config_file: join(root, CONFIG),
      can_write: true,
      written: false,
      add: [...STARTER_GATES],
      skipped: [],
    };
    expect(JSON.parse(init(root, "--json").out)).toEqual(answer);
    expect(JSON.parse(init(root, "--json", "--write").out)).toEqual({
      ...answer,
      written: true,
    });
    expect(JSON.parse(configOf(root))).toEqual({ gates: starterGates });
  });

  it("writes a config that other commands leave as it is, and only once", () => {
    const root = project();
    const config = written(root);
    expect(run(root, "gate", "--list").code).toBe(0);
    expect(configOf(root)).toBe(config);

    const again = init(root, "--write");
    expect(again.code).toBe(0);
    expect(again.out).toContain("Nothing to add");
    expect(configOf(root)).toBe(config);
  });

  it("starts anew from an empty object", () => {
    const root = project({ [CONFIG]: "{}\n" });
    expect(written(root)).toBe(
      `${JSON.stringify({ gates: starterGates }, null, 2)}\n`,
    );
  });
});

const INDENTED = `{
\t"include": ["src/**"],
\t"autoIndex":   false
}`;
const OWN = `{ "name": "Old names", "sql": "SELECT 1", "level": "note" }`;

describe("an existing config", () => {
  it("keeps order, indent and spacing of everything else", () => {
    const config = written(project({ [CONFIG]: INDENTED }));
    expect(config).toStartWith(
      INDENTED.slice(0, -2) + `,\n\t"gates": [\n\t\t{`,
    );
    expect(JSON.parse(config)).toEqual({
      include: ["src/**"],
      autoIndex: false,
      gates: starterGates,
    });
  });

  it("adds behind the gates that are there", () => {
    const before = `{\r\n    "gates": [\r\n        ${OWN}`;
    const after = `\r\n    ],\r\n    "autoIndex": true\r\n}\r\n`;
    const config = written(project({ [CONFIG]: before + after }));
    expect(config).toStartWith(`${before},\r\n        {\r\n            "name"`);
    expect(config).toEndWith(after);
    expect(config).not.toMatch(/[^\r]\n/);
    expect(JSON.parse(config).gates).toEqual([
      JSON.parse(OWN),
      ...starterGates,
    ]);
  });

  it("stays on one line when the list is on one line", () => {
    const config = written(project({ [CONFIG]: `{"gates":[${OWN}]}` }));
    expect(config).toStartWith(`{"gates":[${OWN}, {"name"`);
    expect(JSON.parse(config).gates).toHaveLength(1 + starterGates.length);
  });

  it.each([
    [
      { ...first, recipe: "rule-violations", max: 7 },
      "the config has a gate with this name",
    ],
    [
      { ...first, name: "Mine", max: 7 },
      `your gate "Mine" already asks ${first!.recipe}`,
    ],
  ])(
    "keeps gate %# and says why the starter gate is skipped",
    (own, reason) => {
      const root = project({ [CONFIG]: JSON.stringify({ gates: [own] }) });
      const { out } = init(root, "--write");
      expect(out).toContain(`Skipped "${first!.name}": ${reason}`);
      expect(JSON.parse(configOf(root)).gates).toEqual([
        own,
        ...starterGates.slice(1),
      ]);
      expect(JSON.parse(init(root, "--json").out).skipped).toContainEqual({
        name: first!.name,
        reason,
      });
    },
  );

  it.each([
    ['{\n  // no\n  "autoIndex": true\n}', "comments aren't allowed"],
    ['{ "gates": {} }', "gates"],
    ['{ "autoIndx": true }', "autoIndx"],
  ])("refuses %j and leaves it alone", (text, reason) => {
    const root = project({ [CONFIG]: text });
    const { code, err } = init(root, "--write");
    expect(code).toBe(1);
    expect(err).toContain(join(root, CONFIG));
    expect(err).toContain(reason);
    expect(configOf(root)).toBe(text);
  });

  it("refuses a file that isn't UTF-8 and leaves it alone", () => {
    const root = project({ [CONFIG]: "" });
    const file = join(root, CONFIG);
    const latin1 = Buffer.from(
      '{ "excludeDirNames": ["caf\u00e9"] }',
      "latin1",
    );
    writeFileSync(file, latin1);
    const { code, err } = init(root, "--write");
    expect(code).toBe(1);
    expect(err).toContain(`${file} can't be used, so nothing is added.`);
    expect(err).toContain("UTF-8");
    expect(readFileSync(file).equals(latin1)).toBe(true);
  });

  it("uses the file and the folder that the flags name", () => {
    const root = project({ "gates.json": '{\n  "autoIndex": true\n}\n' });
    expect(
      run(
        root,
        "--config",
        join(root, "gates.json"),
        "gate",
        "--init",
        "--write",
      ).code,
    ).toBe(0);
    expect(readFileSync(join(root, "gates.json"), "utf8")).toStartWith(
      '{\n  "autoIndex": true,\n  "gates": [',
    );
    expect(existsSync(join(root, ".codemap"))).toBe(false);

    const elsewhere = makeDir("codemap-gate-state-");
    run(root, "--state-dir", elsewhere, "gate", "--init", "--write");
    expect(existsSync(join(elsewhere, "config.json"))).toBe(true);
  });

  it.skipIf(!canCreateSymlinks())(
    "isn't written through a link out of the project",
    () => {
      const outside = makeDir("codemap-gate-outside-");
      writeProjectFiles(outside, { "shared.json": "{}\n" });
      const root = project({ ".codemap/README": "" });
      symlinkSync(join(outside, "shared.json"), join(root, CONFIG));
      const { code, err } = init(root, "--write");
      expect(code).toBe(1);
      expect(err).toContain("outside");
      expect(readFileSync(join(outside, "shared.json"), "utf8")).toBe("{}\n");
    },
  );
});

describe.each(["config.ts", "config.js"])("a %s", (name) => {
  const text = `const gates = [];\nexport default { autoIndex: false, gates };\n`;

  it("is never edited: the answer says what to add and where", () => {
    const root = project({ [`.codemap/${name}`]: text });
    const file = join(root, ".codemap", name);
    const shown = init(root);
    expect(shown.code).toBe(0);
    expect(shown.out).toContain(
      JSON.stringify({ gates: starterGates }, null, 2),
    );
    expect(shown.out).toContain(`${file} is code`);
    expect(shown.out).not.toContain("--write");

    const asked = init(root, "--write");
    expect(asked).toEqual({ ...shown, code: 1 });
    expect(JSON.parse(init(root, "--json").out)).toMatchObject({
      config_file: file,
      can_write: false,
      written: false,
    });
    expect(readFileSync(file, "utf8")).toBe(text);
    expect(existsSync(join(root, CONFIG))).toBe(false);
  });

  it("with all starter gates has nothing to add", () => {
    const root = project({
      [`.codemap/${name}`]: `export default ${JSON.stringify({ gates: starterGates })};\n`,
    });
    const { code, out } = init(root, "--write");
    expect(code).toBe(0);
    expect(out).toContain("Nothing to add");
  });
});

it.each([
  [["--write"], "--write needs --init"],
  [["--init", "--base", "main"], "--init"],
  [["--init", "--list"], "--init"],
  [["--init", "--no-auto-index"], "--init"],
  [["--init", "--format", "sarif"], "--init"],
])("refuses gate %j", (args, reason) => {
  const root = project();
  const { code, err } = run(root, "gate", ...args);
  expect(code).toBe(1);
  expect(err).toContain(reason);
  expect(existsSync(join(root, ".codemap"))).toBe(false);
});

it("doesn't make a project folder that isn't there", () => {
  const root = join(makeDir("codemap-gate-init-"), "missing");
  expect(init(root, "--write").code).toBe(1);
  expect(existsSync(root)).toBe(false);
});

it("is named wherever no gates are configured", () => {
  const root = project();
  initGitRepository(root);
  commitProjectFiles(root, "base");
  expect(run(root, "gate").err).toContain(HINT);
  expect(run(root, "gate", "--list").out).toBe(`No gates configured. ${HINT}`);
  expect(run(root, "gate", "--base", "HEAD").err).toContain(HINT);
  written(root);
  expect(run(root, "gate", "--base", "HEAD").err).not.toContain(HINT);
});
