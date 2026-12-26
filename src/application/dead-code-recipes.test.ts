import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createCodemap } from "../api";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { handleRequest } from "./http-server";
import { createMcpServer } from "./mcp-server";

const CLI = join(import.meta.dir, "../index.ts");
const RECIPES = [
  "unimported-exports",
  "exported-functions-without-callers",
] as const;

type Row = Record<string, unknown>;

function createProject(files: Record<string, string>) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "codemap-no-callers-"));
  for (const [file, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), `${source}\n`);
  }
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [CLI, "--root", root, ...args], {
      encoding: "utf8",
    });
    expect(result.status, result.stderr || result.stdout).toBe(0);
    return result;
  };
  const recipe = (id: string, ...args: string[]) => {
    const result = run("query", "--recipe", id, "--json", ...args);
    return { rows: JSON.parse(result.stdout) as Row[], stderr: result.stderr };
  };
  return { root, run, recipe };
}

const namesIn = (rows: Row[], file: string) =>
  rows
    .filter((row) => row["file_path"] === file)
    .map((row) => row["name"])
    .sort();

describe("lazy imports in the no-caller lists", () => {
  const project = createProject({
    "lazy.ts": `export function viaAwait() {}
export function viaThen() {}
export function viaModule() {}
export interface NotLoadable { field: string }`,
    "behind.ts": `export function behindBarrel() {}
function local() {}
export { local as renamedBehindBarrel };
export function notInBarrel() {}`,
    "barrel.ts": `export { behindBarrel, renamedBehindBarrel } from "./behind";`,
    "panel.tsx": "export default function Panel() { return null; }",
    "unlisted.tsx": "export default function Unlisted() { return null; }",
    "consumer.ts": `const { viaAwait: awaited } = await import("./lazy");
import("./lazy").then(({ viaThen: loaded }) => register(loaded));
import("./lazy").then(register);
import("./barrel").then(register);
register(awaited, lazy(() => import("./panel")));`,
  });
  beforeAll(() => void project.run("--full"));
  afterAll(() => rmSync(project.root, { recursive: true, force: true }));

  it.each(RECIPES)("%s leaves out what import() loads", (id) => {
    const { rows } = project.recipe(id);
    expect(namesIn(rows, "lazy.ts")).toEqual(
      id === "unimported-exports" ? ["NotLoadable"] : [],
    );
    expect(namesIn(rows, "behind.ts")).toEqual(["notInBarrel"]);
  });

  it("exported-functions-without-callers leaves out a lazy default export only", () => {
    const { rows } = project.recipe("exported-functions-without-callers");
    expect(namesIn(rows, "panel.tsx")).toEqual([]);
    expect(namesIn(rows, "unlisted.tsx")).toEqual(["Unlisted"]);
  });
});

describe("used_in_file", () => {
  const project = createProject({
    "own.ts": `export const usedByValue = 1;
export type UsedByType = string;
export function recursive(): void { recursive(); }
export type Tree = { children: Tree[] };
export function unused(shadowed: number) { return shadowed; }
export const shadowed = 2;
const local = 3;
export { local as renamed, local };
const exportedOnly = 4;
export { exportedOnly };
const reads: UsedByType[] = [String(usedByValue), String(local)];
void reads;`,
  });
  beforeAll(() => void project.run("--full"));
  afterAll(() => rmSync(project.root, { recursive: true, force: true }));

  it("is 1 only for a use outside the declaration and the export", () => {
    const { rows } = project.recipe("unimported-exports");
    expect(
      Object.fromEntries(rows.map((row) => [row["name"], row["used_in_file"]])),
    ).toEqual({
      usedByValue: 1,
      UsedByType: 1,
      recursive: 0,
      Tree: 0,
      unused: 0,
      shadowed: 0,
      renamed: 1,
      local: 1,
      exportedOnly: 0,
    });
  });
});

describe("framework entry files", () => {
  const component = (name: string) =>
    `export default function ${name}() { return null; }
export function named${name}() {}`;
  const entries = {
    "apps/shop/app/page.tsx": component("Home"),
    "apps/shop/app/(admin)/[id]/layout.tsx": component("AdminLayout"),
    "apps/shop/app/api/pay/route.ts": component("Pay"),
    "apps/shop/app/loading.tsx": component("Loading"),
    "apps/shop/pages/api/hook.ts": component("Hook"),
    "apps/blog/src/pages/feed.ts": component("Feed"),
    "apps/kit/src/routes/+page.server.ts": component("Load"),
    "apps/plain/pages/about.tsx": component("About"),
    "apps/plain/src/app/not-found.tsx": component("NotFound"),
    "apps/remix/app/routes/users.tsx": component("Users"),
    "apps/nuxt/server/api/ping.ts": component("Ping"),
    "standalone/app/page.tsx": component("Standalone"),
  };
  const others = {
    "apps/shop/app/helper.ts": component("Helper"),
    "apps/shop/app/page.test.tsx": component("PageTest"),
    "apps/shop/components/page.tsx": component("NotAPage"),
    "apps/shop/lib/pages/list.ts": component("List"),
    "apps/kit/src/routes/+notes.ts": component("Notes"),
    "apps/vite/src/pages/home.tsx": component("ViteHome"),
    "apps/vite/src/app/loading.tsx": component("ViteLoading"),
  };
  const project = createProject({
    ...entries,
    ...others,
    "apps/shop/next.config.ts": "export default {};",
    "apps/plain/package.json": '{"name":"plain"}',
    "apps/plain/src/nav.ts": 'import Link from "next/link";\nregister(Link);',
    "apps/vite/package.json": '{"name":"vite-app"}',
    "apps/blog/astro.config.mjs": "export default {};",
    "apps/remix/react-router.config.ts": "export default {};",
    "apps/nuxt/nuxt.config.ts": "export default {};",
    "apps/vite/vite.config.ts": "export default {};",
  });
  beforeAll(() => void project.run("--full"));
  afterAll(() => rmSync(project.root, { recursive: true, force: true }));

  it.each(RECIPES)("%s marks them and lists them last", (id) => {
    const { rows } = project.recipe(id);
    const marked = rows.map((row) => row["is_entry_file"]);
    expect(marked).toEqual(marked.toSorted());
    const filesWith = (flag: number) =>
      [
        ...new Set(
          rows
            .filter((row) => row["is_entry_file"] === flag)
            .map((row) => row["file_path"]),
        ),
      ].sort();
    expect(filesWith(1)).toEqual(Object.keys(entries).sort());
    expect(filesWith(0)).toEqual(Object.keys(others).sort());
  });

  it("exported-functions-without-callers leaves coverage_pct null in them", () => {
    const { rows } = project.recipe("exported-functions-without-callers");
    for (const row of rows) {
      expect(row["coverage_pct"]).toBeNull();
    }
  });
});

describe("path_prefix and row_limit", () => {
  const project = createProject({
    "a/one.ts": "export function a1() {}\nexport function a2() {}",
    "a_b/two.ts": "export function b1() {}",
    "aXb/three.ts": "export function c1() {}",
  });
  beforeAll(() => void project.run("--full"));
  afterAll(() => rmSync(project.root, { recursive: true, force: true }));

  it.each(RECIPES)("%s takes a folder, literally", (id) => {
    const { rows, stderr } = project.recipe(id, "--params", "path_prefix=a_b/");
    expect(rows.map((row) => row["name"])).toEqual(["b1"]);
    expect(stderr).not.toContain("row_limit");
  });

  it.each(RECIPES)("%s names the cut", (id) => {
    const { rows, stderr } = project.recipe(id, "--params", "row_limit=3");
    expect(rows).toHaveLength(3);
    expect(stderr).toContain(`${id} shows 3 of 4 rows`);
    expect(project.recipe(id, "--params", "row_limit=4").stderr).not.toContain(
      "row_limit",
    );
  });

  it("names the cut in every output shape", () => {
    for (const shape of [
      ["--summary"],
      ["--group-by", "directory"],
      ["--format", "sarif"],
      ["--with-row-keys", "--json"],
      ["--save-baseline=cut"],
      ["--baseline=cut"],
      ["--surface", join(project.root, ".codemap", "surface.json")],
    ]) {
      expect(
        project.run(
          "query",
          "--recipe",
          "exported-functions-without-callers",
          "--params",
          "row_limit=1",
          ...shape,
        ).stderr,
      ).toContain("exported-functions-without-callers shows 1 of 4 rows");
    }
  });

  it("leaves other recipes alone", () => {
    expect(project.recipe("fan-in").stderr).not.toContain("row_limit");
  });
});

describe("the cut under --changed-since", () => {
  const project = createProject({
    "a.ts": "export function a1() {}\nexport function a2() {}",
    "z.ts": "export function z1() {}\nexport function z2() {}",
  });
  const git = (...args: string[]) =>
    expect(spawnSync("git", args, { cwd: project.root }).status).toBe(0);
  const changedRows = (id: string, limit: number) =>
    project.recipe(
      id,
      "--changed-since",
      "HEAD",
      "--params",
      `row_limit=${limit}`,
    );
  beforeAll(() => {
    git("init", "-q");
    git("add", ".");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "base",
    );
  });
  afterAll(() => rmSync(project.root, { recursive: true, force: true }));

  it.each(RECIPES)("%s counts what the filter leaves", (id) => {
    const change = (file: string) =>
      writeFileSync(
        join(project.root, file),
        `${readFileSync(join(project.root, file), "utf8")}// changed\n`,
      );
    change("z.ts");
    const cut = changedRows(id, 3);
    expect(cut.rows.map((row) => row["name"])).toEqual(["z1"]);
    expect(cut.stderr).toContain(`${id} shows 1 of 2 rows in changed files`);
    git("checkout", "z.ts");
    change("a.ts");
    const whole = changedRows(id, 2);
    expect(whole.rows.map((row) => row["name"])).toEqual(["a1", "a2"]);
    expect(whole.stderr).not.toContain("row_limit");
    git("checkout", "a.ts");
  });

  it("never breaks the answer of a project's own version", () => {
    const own = join(project.root, ".codemap/recipes/unimported-exports");
    mkdirSync(dirname(own), { recursive: true });
    writeFileSync(
      `${own}.md`,
      "---\nparams:\n  - name: row_limit\n    type: number\n    default: 1\n---\nOwn version",
    );
    writeFileSync(
      `${own}.sql`,
      "SELECT file_path AS path, name FROM exports ORDER BY 1, 2 LIMIT ?",
    );
    writeFileSync(join(project.root, "a.ts"), "export const a1 = 2;\n");
    const { rows, stderr } = changedRows("unimported-exports", 1);
    expect(rows).toEqual([{ path: "a.ts", name: "a1" }]);
    expect(stderr).not.toContain("row_limit");
    rmSync(dirname(own), { recursive: true });
    git("checkout", "a.ts");
  });

  it("never breaks the answer of a grouped recipe version without the group column", () => {
    const own = join(project.root, ".codemap/recipes/clones");
    mkdirSync(dirname(own), { recursive: true });
    writeFileSync(
      `${own}.md`,
      "---\nparams:\n  - name: group_limit\n    type: number\n    default: 1\n---\nOwn version",
    );
    writeFileSync(
      `${own}.sql`,
      "SELECT path FROM files ORDER BY 1 DESC LIMIT ?",
    );
    const { rows, stderr } = project.recipe(
      "clones",
      "--params",
      "group_limit=1",
    );
    expect(rows).toEqual([{ path: "z.ts" }]);
    expect(stderr).not.toContain("shows");
    rmSync(dirname(own), { recursive: true });
  });
});

describe("type-only imports of own packages that lead nowhere", () => {
  const project = createProject({
    "packages/lib/package.json": '{"name":"@acme/lib"}',
    "packages/lib/src/index.ts":
      "export type Price = number;\nexport function spare() {}",
    "packages/web/src/shop.ts": `import type { Price } from "@acme/lib";
register(1 as Price);`,
  });
  beforeAll(() => void project.run("--full"));
  afterAll(() => rmSync(project.root, { recursive: true, force: true }));

  it("can hide the use of a type, not of a function", () => {
    expect(project.recipe("unimported-exports").stderr).toContain("unsafe");
    expect(
      project.recipe("exported-functions-without-callers").stderr,
    ).not.toContain("unsafe");
  });
});

describe("imports of own packages that lead nowhere", () => {
  installCodemapTestTeardown();
  const project = createProject({
    "package.json": '{"name":"root","workspaces":["packages/*"]}',
    "packages/lib/package.json":
      '{"name":"@acme/lib","exports":{".":"./dist/bundle.js"}}',
    "packages/lib/src/index.ts":
      "export function price() {}\nexport function spare() {}",
    "packages/web/package.json": '{"name":"@acme/web"}',
    "packages/web/src/shop.ts": `import { price as cost } from "@acme/lib";
import { z } from "zod";
register(cost, z);`,
  });
  beforeAll(() => void project.run("--full"));
  afterAll(() => rmSync(project.root, { recursive: true, force: true }));

  it.each(RECIPES)("%s says that its list is unsafe", (id) => {
    const { rows, stderr } = project.recipe(id);
    expect(rows.length).toBeGreaterThan(0);
    expect(stderr).toContain("This list is unsafe");
    expect(stderr).toContain("1 import of the project's own packages");
    expect(stderr).toContain("@acme/lib");
    expect(stderr).not.toContain("zod");
  });

  it("says it over MCP, for rows and for formatted text", async () => {
    await createCodemap({ root: project.root });
    const server = createMcpServer({ version: "0", root: project.root });
    const client = new Client({ name: "test", version: "0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    try {
      for (const [name, args] of [
        ["query_recipe", {}],
        ["query_recipe", { format: "sarif" }],
        ["query_recipe", { summary: true }],
        ["query_recipe", { group_by: "directory" }],
        ["decision_surface", {}],
      ] as const) {
        const { content } = (await client.callTool({
          name,
          arguments: {
            recipe: "unimported-exports",
            params: { row_limit: 1 },
            ...args,
          },
        })) as { content: { text: string }[] };
        const warnings = content.filter(({ text }) =>
          text.startsWith("@codemap/warning\n"),
        );
        expect(warnings).toHaveLength(1);
        expect(warnings[0]?.text).toContain("@acme/lib");
        expect(warnings[0]?.text).toContain("shows 1 of 2 rows");
      }
    } finally {
      await server.close();
    }
  });

  it("says it over HTTP", async () => {
    await createCodemap({ root: project.root });
    const server = createServer(
      (req, res) =>
        void handleRequest(req, res, {
          version: "0",
          root: project.root,
          host: "127.0.0.1",
          port: 0,
          token: undefined,
        }),
    );
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    try {
      for (const format of ["json", "sarif"]) {
        const response = await fetch(
          `http://127.0.0.1:${port}/tool/query_recipe`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              recipe: "exported-functions-without-callers",
              format,
            }),
          },
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("X-Codemap-Warning")).toContain(
          "@acme/lib",
        );
        await response.text();
      }
    } finally {
      server.close();
    }
  });

  it("is silent once the imports lead to the source", () => {
    writeFileSync(
      join(project.root, "packages/lib/package.json"),
      '{"name":"@acme/lib","exports":{".":"./dist/index.js"}}',
    );
    project.run("--full");
    const { rows, stderr } = project.recipe("unimported-exports");
    expect(rows.map((row) => row["name"])).toEqual(["spare"]);
    expect(stderr).not.toContain("@acme/lib");
  });
});

describe("exported-functions-without-callers coverage_pct", () => {
  const project = createProject({
    "work.ts": "export function measured() {}\nexport function unknown() {}",
    "lcov.info":
      "SF:work.ts\nFN:1,measured\nFNDA:0,measured\nDA:1,0\nend_of_record",
  });
  beforeAll(() => {
    project.run("--full");
    project.run("ingest-coverage", "lcov.info");
  });
  afterAll(() => rmSync(project.root, { recursive: true, force: true }));

  it("shows measured zero as 0, not-measured as null, measured zero first", () => {
    const { rows } = project.recipe("exported-functions-without-callers");
    expect(rows.map((row) => [row["name"], row["coverage_pct"]])).toEqual([
      ["measured", 0],
      ["unknown", null],
    ]);
  });
});

describe("ignore comments", () => {
  const project = createProject({
    "a.ts":
      "// codemap-ignore-next-line untested-and-dead\nexport function old() {}",
    "b.ts": `// codemap-ignore-file untested-and-dead
// codemap-ignore-next-line exported-functions-without-callers
export function ignored() {}
export function other() {}`,
  });
  beforeAll(() => void project.run("--full"));
  afterAll(() => rmSync(project.root, { recursive: true, force: true }));

  it("with the old recipe name have no effect, and a message says so once", () => {
    const { rows, stderr } = project.recipe(
      "exported-functions-without-callers",
    );
    expect(rows.map((row) => row["name"])).toEqual(["old", "other"]);
    expect(stderr.match(/Ignore comments[^\n]*/g)).toEqual([
      'Ignore comments with the old name "untested-and-dead" have no effect. Write "exported-functions-without-callers" in a.ts and 1 more.',
    ]);
  });

  it("with a name that was never renamed say nothing", () => {
    expect(project.recipe("unimported-exports").stderr).not.toContain(
      "Ignore comments",
    );
  });
});
