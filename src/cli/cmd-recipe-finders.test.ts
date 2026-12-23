import { beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { tempDirs } from "../test-helpers/temp-dirs";

const CLI = join(import.meta.dir, "..", "index.ts");

setDefaultTimeout(60_000);

const FILES: Record<string, string> = {
  ".codemap/config.json": '{ "synthesis": { "heuristicCalls": true } }\n',
  "src/ui.tsx": `import { motion } from "motion";

export function Tab() {
  return <i />;
}
export const Sidebar = { Tab };

export function Page() {
  return (
    <>
      <Sidebar.Tab active />
      <motion.div active />
      <div active />
    </>
  );
}
`,
  "src/controller.ts": `@Controller("cats")
export class Cats {
  constructor(@Inject(TOKEN) private readonly store: Store) {}

  @Get(":id")
  find(@Param("id") id: string, @Body() body: Dto) {}

  @Logger.Wrap
  log() {}
}
`,
  "src/a/button.ts": "export const Button = 1;\n",
  "src/b/button.ts": "export const Button = 2;\n",
  "src/barrel.ts": 'export { Button } from "./a/button";\n',
  "src/use-a.ts": 'import { Button } from "./a/button";\n',
  "src/use-b.ts": 'import { Button } from "./b/button";\n',
  "src/use-barrel.ts": 'import { Button } from "./barrel";\n',
  "src/use-package.ts": 'import { Button } from "some-ui";\n',
  "src/card.tsx": `export default function Card() {
  return null;
}
`,
  "src/alias.ts": "const inner = 1;\nexport { inner as outer };\n",
  "src/card-barrel.ts": 'export { default as ProductCard } from "./card";\n',
  "src/star.ts": 'export * from "./alias";\n',
  "src/state.ts": `export function exact(s: AppState) {}
export function union(s: AppState | null) {}
export function generic(s: Readonly<AppState>[]) {}
export function longer(s: MyAppState, t: AppStates) {}
export function handler(s: (state: AppState) => void) {}
export function noted(
  s: {
    // Not an AppState.
    id: string;
  },
) {}
export function wrapped(
  s: Pick<
    Map<string, AppState["zoom"]>,
    "get"
  >,
) {}
`,
  "src/base.ts": "export class Base {}\n",
  "src/other-base.ts": "export class Base {}\n",
  "src/child.ts": `import { Base } from "./base";
export class Child extends Base {}
`,
  "src/external.ts": `import { Base } from "some-lib";
export class External extends Base {}
`,
};

const tempDir = tempDirs();
let root: string;

function codemap(...args: string[]) {
  const proc = Bun.spawnSync([process.execPath, CLI, "--root", root, ...args], {
    env: process.env,
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
  };
}

function rows(recipe: string, params = ""): Record<string, unknown>[] {
  const out = codemap(
    "query",
    "--json",
    "--recipe",
    recipe,
    ...(params === "" ? [] : ["--params", params]),
  );
  expect(out.exitCode).toBe(0);
  return JSON.parse(out.stdout) as Record<string, unknown>[];
}

function column(recipe: string, params: string, name: string): unknown[] {
  return rows(recipe, params).map((row) => row[name]);
}

beforeAll(() => {
  root = tempDir("codemap-recipe-finders-");
  for (const [path, text] of Object.entries(FILES)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  expect(codemap("--full").exitCode).toBe(0);
});

describe("JSX tag names", () => {
  it("finds a tag by the name as written", () => {
    const lines = (tag: string) =>
      column("find-jsx-usages", `component_name=${tag}`, "line_start");
    expect(lines("Sidebar.Tab")).toEqual([11]);
    expect(lines("motion.div")).toEqual([12]);
    expect(lines("div")).toEqual([13]);
    expect(lines("Tab")).toEqual([]);
  });

  it("renames an attribute on one tag only", () => {
    const lines = (tag: string) =>
      column(
        "migrate-jsx-prop",
        `old_name=active,new_name=on,component_name=${tag}`,
        "line_start",
      );
    expect(lines("Sidebar.Tab")).toEqual([11]);
    expect(lines("div")).toEqual([13]);
  });

  it("still renames the object of a member tag", () => {
    expect(
      rows("rename-preview", "old=Sidebar,new=Nav").filter(
        (row) => row["file_path"] === "src/ui.tsx" && row["line_start"] === 11,
      ),
    ).toHaveLength(1);
  });

  it("still sees a member tag as a call of the component", () => {
    const out = codemap(
      "query",
      "--json",
      "SELECT callee_name FROM calls WHERE provenance = 'heuristic' AND caller_name = 'Page'",
    );
    expect(JSON.parse(out.stdout)).toEqual([{ callee_name: "Tab" }]);
  });
});

describe("find-decorator-usage", () => {
  it("lists parameter decorators with their target and arguments", () => {
    expect(
      rows("find-decorator-usage").map((row) => [
        row["name"],
        row["target_kind"],
        row["target_name"],
        row["args_text"],
      ]),
    ).toEqual([
      ["Controller", "class", "Cats", '"cats"'],
      ["Inject", "parameter", "store", "TOKEN"],
      ["Get", "method", "find", '":id"'],
      ["Param", "parameter", "id", '"id"'],
      ["Body", "parameter", "body", null],
      ["Wrap", "method", "log", null],
    ]);
  });

  it("takes a decorator name", () => {
    expect(column("find-decorator-usage", "name=Body", "target_name")).toEqual([
      "body",
    ]);
  });
});

describe("find-import-sites", () => {
  const files = (params: string) =>
    column("find-import-sites", params, "file_path");

  it("lists every module's symbol without a module", () => {
    expect(files("imported_name=Button")).toEqual([
      "src/use-a.ts",
      "src/use-b.ts",
      "src/use-barrel.ts",
      "src/use-package.ts",
    ]);
  });

  it("takes a target file, also through a barrel", () => {
    expect(files("imported_name=Button,module=src/a/button.ts")).toEqual([
      "src/use-a.ts",
      "src/use-barrel.ts",
    ]);
  });

  it("takes the module as written", () => {
    expect(files("imported_name=Button,module=some-ui")).toEqual([
      "src/use-package.ts",
    ]);
  });
});

describe("find-export-sites", () => {
  const sites = (name: string) =>
    rows("find-export-sites", `name=${name}`).map((row) => [
      row["file_path"],
      row["name"],
      row["to_file"],
      row["to_name"],
      row["truncated"],
    ]);

  it("finds a default export by its local name", () => {
    expect(sites("Card")).toEqual([
      ["src/card-barrel.ts", "ProductCard", "src/card.tsx", "Card", 0],
      ["src/card.tsx", "default", null, null, null],
    ]);
  });

  it("finds a renamed export by both names, also through export *", () => {
    const expected = [
      ["src/alias.ts", "outer", null, null, null],
      ["src/star.ts", "outer", "src/alias.ts", "inner", 0],
    ];
    expect(sites("inner")).toEqual(expected);
    expect(sites("outer")).toEqual(expected);
  });

  it("replaces barrel-chains", () => {
    expect(codemap("query", "--recipe", "barrel-chains").exitCode).toBe(1);
  });
});

describe("find-by-param-type", () => {
  const owners = (type: string) =>
    column("find-by-param-type", `type_text=${type}`, "owner_name");

  it("finds the type as a word inside a longer type", () => {
    expect(owners("AppState")).toEqual([
      "exact",
      "generic",
      "handler",
      "union",
      "wrapped",
    ]);
    expect(owners("AppState | null")).toEqual(["union"]);
  });
});

describe("type-descendants", () => {
  it("keeps descendants in other files and lists unresolved bases", () => {
    expect(
      rows("type-descendants", "symbol_name=Base,file_path=src/base.ts").map(
        (row) => [row["descendant_name"], row["unresolved_base"]],
      ),
    ).toEqual([
      ["Child", null],
      ["External", "Base"],
    ]);
  });

  it("lists no descendant of the other base of that name", () => {
    expect(
      rows(
        "type-descendants",
        "symbol_name=Base,file_path=src/other-base.ts",
      ).map((row) => row["descendant_name"]),
    ).toEqual(["External"]);
  });
});
