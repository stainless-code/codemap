import { expect, it } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { askHttp, askMcp } from "../test-helpers/ask-server";
import {
  commitProjectFiles,
  initGitRepository,
  writeProjectFiles,
} from "../test-helpers/git-repo";
import { replaceGit } from "../test-helpers/git-shim";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { tempDirs } from "../test-helpers/temp-dirs";

installCodemapTestTeardown();

const makeDir = tempDirs();
const CLI = join(import.meta.dir, "..", "index.ts");
const CONFIG = ".codemap/config.json";
const DEAD_CODE = ["unimported-exports", "exported-functions-without-callers"];

interface Gate {
  name: string;
  status: string;
  warnings?: string[];
}

const FILES = {
  "packages/lib/package.json":
    '{"name":"@acme/lib","exports":{".":"./dist/bundle.js"}}',
  "packages/lib/src/index.ts":
    "// codemap-ignore-file untested-and-dead\nexport function price() {}\nexport function spare() {}\n",
  "packages/web/shop.ts":
    'import { price } from "@acme/lib";\nregister(price);\n',
  "packages/web/old.js": "module.exports = {};\n",
  "packages/web/App.vue": "<script setup></script>\n",
};

function project(config: object, files: Record<string, string> = FILES) {
  const root = makeDir("codemap-gate-messages-");
  initGitRepository(root);
  commitProjectFiles(root, "base", {
    ...files,
    [CONFIG]: JSON.stringify(config),
  });
  return root;
}

function run(root: string, ...args: string[]) {
  const { stdout, stderr } = Bun.spawnSync(
    [process.execPath, CLI, "--root", root, ...args],
    { cwd: root, env: { ...process.env } },
  );
  return { out: stdout.toString(), err: stderr.toString().trimEnd() };
}

const gatesOn = (recipes: string[], settings: object = {}) => ({
  gates: recipes.map((recipe) => ({ name: recipe, recipe, level: "error" })),
  ...settings,
});

function messagesOfQuery(root: string, recipe: string): string[] {
  const { err } = run(root, "query", "--json", "--recipe", recipe);
  return err
    .split("\n")
    .filter((line) => !/^@codemap\/(actions|left-out)/.test(line));
}

const withoutCountOfLeftOut = (messages: string[] | undefined) =>
  messages?.filter(
    (message) => !message.includes("in a way that codemap can't follow"),
  );

it("shows the messages of query in every format", async () => {
  const root = project(gatesOn(DEAD_CODE, { include: ["**/*.{ts,js,json}"] }));
  run(root, "--full");
  const [ofExports, ofFunctions] = DEAD_CODE.map((id) =>
    messagesOfQuery(root, id),
  );
  expect(ofExports!.toSorted()).toEqual([
    expect.stringContaining("1 file exports with `module.exports`"),
    expect.stringContaining("1 .vue file isn't read"),
    expect.stringContaining("1 import of the project's own packages"),
  ]);
  const onlyFunctions = ofFunctions!.filter(
    (message) => !ofExports!.includes(message),
  );
  expect(onlyFunctions).toEqual([
    expect.stringContaining("No coverage data is loaded"),
    expect.stringContaining('the old name "untested-and-dead"'),
  ]);
  expect(ofFunctions).toHaveLength(ofExports!.length + onlyFunctions.length);

  const { gates } = JSON.parse(run(root, "gate", "--json").out);
  expect(
    gates.map(({ warnings }: Gate) => withoutCountOfLeftOut(warnings)),
  ).toEqual([ofExports, ofFunctions]);

  const terminal = run(root, "gate").out;
  for (const message of ofFunctions!) {
    expect(terminal).toContain(`\n  ${message}\n`);
  }

  const both =
    'Gates "unimported-exports", "exported-functions-without-callers"';
  const notices = [
    ...ofExports!.map((message) => `${both}: ${message}`),
    ...onlyFunctions.map(
      (message) => `Gate "exported-functions-without-callers": ${message}`,
    ),
  ];
  const as = (format: string) =>
    run(root, "gate", "--format", format).out.trimEnd();
  const isNotice = (line: string) => /^(- `+|::notice::)Gate/.test(line);
  const noticesIn = (text: string) =>
    text
      .split("\n")
      .filter(isNotice)
      .map((line) => line.replace(/^(- (`+) ?|::notice::)|\s?`+$/g, ""))
      .filter((line) => !line.includes("in a way that codemap can't follow"));
  expect(noticesIn(as("annotations"))).toEqual(notices);
  expect(noticesIn(as("markdown"))).toEqual(notices);
  const sarif = join(makeDir("codemap-gate-sarif-"), "gate.sarif");
  writeFileSync(sarif, as("sarif"));
  expect(noticesIn(run(root, "pr-comment", sarif).out)).toEqual(notices);

  const [overMcp] = await askMcp(root, "gate", {});
  expect(
    JSON.parse(overMcp!).gates.map(({ warnings }: Gate) =>
      withoutCountOfLeftOut(warnings),
    ),
  ).toEqual([ofExports, ofFunctions]);
  const overHttp = await askHttp(root, "gate", { format: "markdown" });
  expect(noticesIn(overHttp.body)).toEqual(notices);
});

const PARAMS: Record<string, Record<string, string>> = {
  "call-path": { from: "price", to: "spare" },
  "copies-of-file": { target: "packages/web/shop.ts" },
  "find-by-param-type": { type_text: "Price" },
  "find-call-sites": { callee: "register" },
  "find-export-sites": { name: "price" },
  "find-import-sites": { imported_name: "price" },
  "find-jsx-usages": { component_name: "App" },
  "find-references": { name: "price" },
  "find-symbol-references": {
    name: "price",
    file_path: "packages/lib/src/index.ts",
  },
  "find-text": { text: "price" },
  "importers-of-file": { target: "packages/web/shop.ts" },
  "migrate-deprecated": { symbol: "price", replacement: "cost" },
  "migrate-import-source": { old_source: "@acme/lib", new_source: "lib" },
  "migrate-jsx-prop": { old_name: "a", new_name: "b" },
  "public-api": { entry: "packages/lib/src/index.ts" },
  "rename-preview": { old: "price", new: "cost" },
  "type-ancestors": { symbol_name: "Price" },
  "type-descendants": { symbol_name: "Price" },
};

it("has the messages of query for every bundled recipe", async () => {
  const settings = {
    clones: { enabled: true },
    boundaries: [{ name: "b", from_glob: "a/**", to_glob: "b/**" }],
  };
  const root = project(settings);
  const recipes: { id: string }[] = JSON.parse(
    run(root, "recipes", "--json").out,
  );
  const lcov = join(makeDir("codemap-gate-lcov-"), "lcov.info");
  writeFileSync(
    lcov,
    "SF:packages/lib/src/index.ts\nFN:2,price\nFNDA:0,price\nDA:2,0\nend_of_record\n",
  );
  run(root, "--full");
  run(root, "ingest-coverage", lcov);
  writeProjectFiles(root, {
    [CONFIG]: JSON.stringify({
      ...settings,
      gates: recipes.map(({ id }) => ({
        name: id,
        recipe: id,
        level: "note",
        params: PARAMS[id],
      })),
    }),
  });

  const [answer] = await askMcp(root, "gate", {});
  const { gates } = JSON.parse(answer!) as { gates: Gate[] };
  const ofGates = Object.fromEntries(
    gates.map(({ name, warnings = [] }) => [name, warnings.join(" ")]),
  );
  const ofQueries: Record<string, string> = {};
  for (const { id } of recipes) {
    const blocks = await askMcp(root, "query_recipe", {
      recipe: id,
      params: PARAMS[id],
    });
    const warning = blocks.find((text) => text.startsWith("@codemap/warning"));
    ofQueries[id] = warning?.replace("@codemap/warning\n", "") ?? "";
  }
  expect(ofGates).toEqual(ofQueries);
  expect(Object.values(ofQueries).filter(Boolean).length).toBeGreaterThan(4);
}, 120_000);

it("shows them for a new gate and for the scopes with a base", () => {
  const [recipe] = DEAD_CODE;
  const gate = { recipe, level: "error" };
  const root = project({
    gates: [
      { ...gate, name: "introduced", scope: "introduced" },
      { ...gate, name: "changed", scope: "changed" },
    ],
  });
  writeProjectFiles(root, {
    [CONFIG]: JSON.stringify({ gates: [{ ...gate, name: "new" }] }),
  });
  run(root, "--full");
  const messages = messagesOfQuery(root, recipe!);
  const { gates, changes } = JSON.parse(
    run(root, "gate", "--json", "--base", "HEAD").out,
  );
  expect(
    gates.map(({ warnings }: Gate) => withoutCountOfLeftOut(warnings)),
  ).toEqual([messages, messages]);
  expect(
    withoutCountOfLeftOut(changes.gates.at(-1).after_merge.warnings),
  ).toEqual(messages);
});

it("doesn't let a message change the result", () => {
  const root = project({
    gates: DEAD_CODE.map((recipe) => ({
      name: recipe,
      recipe,
      level: "error",
      max: 10,
    })),
  });
  const { status, gates } = JSON.parse(run(root, "gate", "--json").out);
  expect(status).toBe("pass");
  expect(gates[0].warnings).toBeArray();
});

it("lists the files of the project once for all gates", () => {
  const listings = (count: number): number => {
    const root = project({
      gates: Array.from({ length: count }, (_, i) => ({
        name: `gate ${i}`,
        recipe: DEAD_CODE[i % 2],
        level: "note",
      })),
    });
    run(root, "--full");
    const log = join(makeDir("codemap-gate-git-"), "log");
    writeFileSync(log, "");
    const restore = replaceGit("*ls-files*", `echo x >> '${log}'`);
    try {
      run(root, "gate", "--json");
    } finally {
      restore();
    }
    return readFileSync(log, "utf8").length;
  };
  expect(listings(6)).toBe(listings(1));
});
