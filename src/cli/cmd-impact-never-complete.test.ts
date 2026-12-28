import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { findImpact } from "../application/impact-answer";
import { resolveCodemapConfig } from "../config";
import { closeDb, openDb } from "../db";
import type { CodemapDatabase } from "../db";
import { initCodemap } from "../runtime";
import { createRenameProject } from "../test-helpers/rename-project";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

const FUNCTION = "function";
const OBJECT = "object";
const OPEN_OBJECT = "object that holds its functions itself";

const LEAVES: Record<
  string,
  { files: Record<string, string>; export: string; is: string; member?: string }
> = {
  "a function": {
    files: { "lib.ts": "export function NAME() {}" },
    export: "NAME",
    is: FUNCTION,
  },
  "a default export": {
    files: { "lib.ts": "export default function NAME() {}" },
    export: "default",
    is: FUNCTION,
  },
  "exports.name of CommonJS": {
    files: { "lib.js": "exports.NAME = function NAME() {};" },
    export: "NAME",
    is: FUNCTION,
  },
  "a namespace import that is the default export": {
    files: {
      "in.ts": "export function NAME() {}",
      "lib.ts": 'import * as all from "./in";\nexport default all;',
    },
    export: "default",
    is: OPEN_OBJECT,
  },
  "a namespace import that is exported": {
    files: {
      "in.ts": "export function NAME() {}",
      "lib.ts": 'import * as all from "./in";\nexport { all };',
    },
    export: "all",
    is: OPEN_OBJECT,
  },
  "an object literal": {
    files: { "lib.ts": "export const api = { NAME() {} };" },
    export: "api",
    is: OPEN_OBJECT,
  },
  "an object that is the default export": {
    files: { "lib.ts": "const api = { NAME() {} };\nexport default api;" },
    export: "default",
    is: OPEN_OBJECT,
  },
  "a frozen object": {
    files: { "lib.ts": "export const api = Object.freeze({ NAME() {} });" },
    export: "api",
    is: OPEN_OBJECT,
  },
  "a class": {
    files: {
      "lib.ts": "class Box { NAME() {} }\nexport const box = new Box();",
    },
    export: "box",
    is: OBJECT,
  },
  "a namespace": {
    files: { "lib.ts": "export namespace Unit { export function NAME() {} }" },
    export: "Unit",
    is: OPEN_OBJECT,
  },
};

const ARRIVES: Record<
  string,
  (name: string) => [statement: string, value: string, barrel?: string]
> = {
  "import { a as b }": (name) => [
    `import { ${name} as got } from "./lib";`,
    "got",
  ],
  "import * as": (name) => ['import * as lib from "./lib";', `lib.${name}`],
  "require with a new name": (name) => [
    `const { ${name}: got } = require("./lib");`,
    "got",
  ],
  "import()": (name) => [
    `const { ${name}: got } = await import("./lib");`,
    "got",
  ],
  "import from an alias that nobody explains": (name) => [
    name === "default"
      ? 'import got from "@/lib";'
      : `import { ${name} as got } from "@/lib";`,
    "got",
  ],
  "a re-export from an alias that nobody explains": (name) => [
    'import { got } from "./barrel";',
    "got",
    `export { ${name} as got } from "~/lib";`,
  ],
  "a barrel with a new name": (name) => [
    'import { got } from "./barrel";',
    "got",
    `export { ${name} as got } from "./lib";`,
  ],
  "import * as of a barrel": (name) => [
    'import * as all from "./barrel";',
    "all.got",
    `export { ${name} as got } from "./lib";`,
  ],
};

const USES: Record<string, Record<string, (value: string) => string>> = {
  [FUNCTION]: {
    "a call": (value) => `${value}();`,
    "a call under a new name": (value) => `const run = ${value}; run();`,
    "a list": (value) => `[1].map(${value});`,
  },
  [OBJECT]: {
    "a call": (value) => `${value}.NAME();`,
    "a new name": (value) => `const { NAME: run } = ${value}; run();`,
    "a new name with a default": (value) =>
      `const { NAME: run = null } = ${value}; run();`,
    "a new name in an assignment": (value) =>
      `let run; ({ NAME: run } = ${value}); run();`,
    "a new name in a loop": (value) =>
      `for (const { NAME: run } of [${value}]) run();`,
    "a new name in a parameter": (value) =>
      `[${value}].forEach(({ NAME: run }) => run());`,
    "a new name without a type": (value) =>
      `const { NAME: run } = ${value} as any; run();`,
    "the same name, passed on": (value) =>
      `const { NAME } = ${value}; [1].map(NAME);`,
    "a string key": (value) => `const { "NAME": run } = ${value}; run();`,
    "a key of the run time": (value) =>
      `for (const key of keys()) ${value}[key]();`,
  },
};
USES[OPEN_OBJECT] = {
  ...USES[OBJECT],
  "a loop over its values": (value) =>
    `Object.values(${value}).forEach((run: any) => run());`,
  "a loop over its entries": (value) =>
    `for (const [key, run] of Object.entries(${value})) run();`,
  "a copy": (value) => `use(Object.assign({}, ${value}));`,
  "a spread": (value) => `const copy = { ...${value} };`,
  "a spread in an argument": (value) => `use({ ...${value} });`,
  "an argument": (value) => `use(${value});`,
  "a property": (value) => `use({ methods: ${value} });`,
  "a list": (value) => `const list = [${value}];`,
  "a new variable": (value) => `const same = ${value};`,
  "an assignment": (value) => `let same; same = ${value};`,
  "the rest of a pattern": (value) => `const { other, ...rest } = ${value};`,
  "a return": (value) => `return ${value};`,
};

const cases = Object.entries(LEAVES).flatMap(([leaves, lib]) =>
  Object.entries(ARRIVES)
    .filter(([arrives]) => !(lib.files["in.ts"] && arrives.includes("alias")))
    .flatMap(([arrives, arrive]) =>
      [
        ...Object.entries(USES[lib.is]!).map(
          ([uses, use]) => [uses, "use.ts", use] as const,
        ),
        ...(arrives.startsWith("import {")
          ? [["a component", "use.vue", USES[lib.is]!["a call"]!] as const]
          : []),
      ].map(([uses, file, use]) => ({
        title: `${leaves}, ${arrives}, ${uses}`,
        lib,
        arrive,
        file,
        use,
      })),
    ),
);

const FILES = Object.fromEntries(
  cases.flatMap(({ lib, arrive, file, use }, index) => {
    const [statement, value, barrel] = arrive(lib.export);
    const code = statement.startsWith("import")
      ? `${statement}\nexport function user() {\n  ${use(value)}\n}`
      : `export async function user() {\n  ${statement}\n  ${use(value)}\n}`;
    const files = {
      ...lib.files,
      ...(barrel && { "barrel.ts": barrel }),
      [file]: file === "use.vue" ? `<script>\n${code}\n</script>` : code,
    };
    return Object.entries(files).map(([path, text]) => [
      `case${index}/${path}`,
      `${text.replaceAll("NAME", `name${index}`)}\n`,
    ]);
  }),
);

let project: ReturnType<typeof createRenameProject>;
let db: CodemapDatabase;

beforeAll(async () => {
  project = createRenameProject();
  await project.index({ "package.json": "{}", ...FILES });
  initCodemap(resolveCodemapConfig(project.root, undefined));
  db = openDb();
}, 60_000);

afterAll(() => {
  closeDb(db);
  project.remove();
});

describe("impact doesn't call a list complete that leaves out", () => {
  it.each([
    ["in the whole project", false],
    ["of one definition", true],
  ])("any of the ways to use a function, %s", (_, isScoped) => {
    const missed = cases.flatMap(({ title }, index) => {
      const { answer, ...facts } = findImpact(db, {
        target: `name${index}`,
        inPath: isScoped ? `case${index}/` : undefined,
        direction: "up",
        root: project.root,
      });
      const isNamed = ["use.", "barrel."].some((file) =>
        JSON.stringify(facts).includes(`case${index}/${file}`),
      );
      return !isNamed && answer.includes("codemap knows of no") ? [title] : [];
    });
    expect(missed).toEqual([]);
  });
});
