import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { realpathSync, rmSync } from "node:fs";
import { join } from "node:path";

import {
  commitProjectFiles,
  gitRun,
  initGitRepository,
  writeProjectFiles,
} from "../test-helpers/git-repo";
import { serverClients } from "../test-helpers/server-clients";
import type { Ask } from "../test-helpers/server-clients";
import { tempDirs } from "../test-helpers/temp-dirs";

const CLI = join(import.meta.dir, "../index.ts");
const CONFIG = ".codemap/config.json";
const RECIPES = [
  "unimported-exports",
  "exported-functions-without-callers",
] as const;

const makeDir = tempDirs();
const { startMcp, startHttp } = serverClients();

type Row = Record<string, unknown>;

function createProject(files: Record<string, string>) {
  const root = realpathSync(makeDir("codemap-entry-files-"));
  const write = (added: Record<string, string>) =>
    writeProjectFiles(root, added);
  write(files);
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [CLI, "--root", root, ...args], {
      encoding: "utf8",
    });
  const query = (...args: string[]) => {
    const { status, stdout, stderr } = run("query", "--json", ...args);
    expect(status, stderr || stdout).toBe(0);
    return { rows: JSON.parse(stdout) as Row[], stderr };
  };
  return { root, write, run, query };
}

// #688: an indexed config file would refresh the index by itself.
const configWith = (settings: object) =>
  JSON.stringify({ include: ["**/*.{ts,tsx}"], ...settings });
const entryFiles = (...globs: string[]) => configWith({ entryFiles: globs });

const component = (name: string) =>
  `export default function ${name}() { return null; }
export function named${name}() {}
`;

const WITH_UNCERTAIN = ["--params", "include_uncertain=1,row_limit=-1"];
const whyByFile = (rows: Row[]) =>
  Object.fromEntries(rows.map((row) => [row["file_path"], row["why"]]));

describe("built-in rules", () => {
  const entries = {
    "apps/shop/app/page.tsx": component("Home"),
    "apps/shop/app/(admin)/[id]/layout.tsx": component("AdminLayout"),
    "apps/shop/app/api/pay/route.ts": component("Pay"),
    "apps/shop/app/api/og/route.tsx": component("Image"),
    "apps/shop/app/api/legacy/route.jsx": component("Legacy"),
    "apps/shop/app/loading.tsx": component("Loading"),
    "apps/shop/pages/api/hook.ts": component("Hook"),
    "apps/shop/instrumentation.ts": component("Register"),
    "apps/shop/src/instrumentation-client.ts": component("Client"),
    "apps/shop/middleware.ts": component("Middleware"),
    "apps/shop/src/proxy.ts": component("Proxy"),
    "apps/blog/src/pages/feed.ts": component("Feed"),
    "apps/kit/src/routes/+page.server.ts": component("Load"),
    "apps/kit/src/hooks.ts": component("Hooks"),
    "apps/kit/src/hooks.server.ts": component("ServerHooks"),
    "apps/kit/src/hooks.client.ts": component("ClientHooks"),
    "apps/kit/src/params.ts": component("Params"),
    "apps/kit/src/params/slug.ts": component("Slug"),
    "apps/plain/pages/about.tsx": component("About"),
    "apps/plain/src/app/not-found.tsx": component("NotFound"),
    "apps/remix/app/routes/users.tsx": component("Users"),
    "apps/nuxt/server/api/ping.ts": component("Ping"),
    "standalone/app/page.tsx": component("Standalone"),
  };
  const others = {
    "apps/shop/proxy.config.ts": component("ProxyConfig"),
    "apps/shop/app/helper.ts": component("Helper"),
    "apps/shop/app/page.test.tsx": component("PageTest"),
    "apps/shop/components/page.tsx": component("NotAPage"),
    "apps/shop/lib/pages/list.ts": component("List"),
    "apps/shop/src/lib/instrumentation.ts": component("Lib"),
    "apps/shop/src/lib/middleware.ts": component("LibMiddleware"),
    "apps/kit/src/routes/+notes.ts": component("Notes"),
    "apps/kit/src/lib/hooks.ts": component("LibHooks"),
    "apps/vite/src/hooks.ts": component("ViteHooks"),
    "apps/vite/src/params/slug.ts": component("ViteSlug"),
    "apps/vite/middleware.ts": component("ViteMiddleware"),
    "apps/vite/src/pages/home.tsx": component("ViteHome"),
    "apps/vite/src/app/loading.tsx": component("ViteLoading"),
  };
  const files = {
    ...entries,
    ...others,
    "apps/shop/next.config.ts": "export default {};",
    "apps/plain/package.json": '{"name":"plain"}',
    "apps/plain/src/nav.ts": 'import Link from "next/link";\nregister(Link);',
    "apps/vite/package.json": '{"name":"vite-app"}',
    "apps/kit/package.json":
      '{"name":"kit","devDependencies":{"@sveltejs/kit":"3.0.0"}}',
    "apps/blog/astro.config.mjs": "export default {};",
    "apps/remix/react-router.config.ts": "export default {};",
    "apps/nuxt/nuxt.config.ts": "export default {};",
    "apps/vite/vite.config.ts": "export default {};",
  };

  it.each(RECIPES)(
    "%s says that something outside may call them, and lists them last",
    (id) => {
      const { rows } = createProject(files).query(
        "--recipe",
        id,
        ...WITH_UNCERTAIN,
      );
      const marked = rows.map((row) => row["why"] === "called_from_outside");
      expect(marked).toEqual(marked.toSorted());
      const inCode = rows.filter(
        ({ file_path }) => String(file_path) in { ...entries, ...others },
      );
      expect(whyByFile(inCode)).toEqual({
        ...Object.fromEntries(
          Object.keys(others).map((file) => [
            file,
            file.includes(".test.") ? "no_use_found" : "file_not_imported",
          ]),
        ),
        ...Object.fromEntries(
          Object.keys(entries).map((file) => [file, "called_from_outside"]),
        ),
      });
      if (id === "exported-functions-without-callers") {
        expect(new Set(rows.map((row) => row["coverage_pct"]))).toEqual(
          new Set([null]),
        );
      }
    },
  );
});

describe("the folders of Nitro", () => {
  const inServer = (app: string) =>
    [
      "api/ping.get.ts",
      "routes/users/[id].mts",
      "middleware/auth.js",
      "plugins/log.tsx",
      "tasks/clean.cjs",
      "modules/own/index.mjs",
      "utils/sum.ts",
    ].map((file) => `${app}server/${file}`);
  const withPackage = (name: string) =>
    JSON.stringify({ devDependencies: { [name]: "1.0.0" } });

  it("are those in server/ of the app that has Nitro", () => {
    const loaded = [
      "apps/three/",
      "apps/two/",
      "apps/config-only/",
      "apps/nuxt/",
    ].flatMap(inServer);
    const unused = [
      ...inServer(""),
      ...inServer("apps/plain/"),
      "apps/three/plugins/log.ts",
      "apps/three/server/lib/old.ts",
    ];
    const { rows } = createProject({
      ...Object.fromEntries(
        [...loaded, ...unused].map((file) => [file, "export default 1;\n"]),
      ),
      "package.json": "{}",
      "apps/plain/package.json": withPackage("vite"),
      "apps/three/package.json": withPackage("nitro"),
      "apps/two/package.json": withPackage("nitropack"),
      "apps/config-only/package.json": "{}",
      "apps/config-only/nitro.config.ts": "export default {};\n",
      "apps/nuxt/package.json": "{}",
      "apps/nuxt/nuxt.config.ts": "export default {};\n",
    }).query(
      "--recipe",
      "unreached-files",
      "--params",
      "row_limit=-1,include_uncertain=1",
    );
    expect(rows.map((row) => row["file_path"]).toSorted()).toEqual(
      unused.toSorted(),
    );
  });

  it("may be read from outside", () => {
    const { rows } = createProject({
      "package.json": withPackage("nitro"),
      "server/plugins/log.ts": component("Log"),
      "lib/lost.ts": component("Lost"),
    }).query("--recipe", "unimported-exports", ...WITH_UNCERTAIN);
    expect(whyByFile(rows)).toEqual({
      "lib/lost.ts": "file_not_imported",
      "server/plugins/log.ts": "called_from_outside",
    });
  });
});

describe("the setting", () => {
  const files = {
    "app/page.tsx": component("Home"),
    "db/migrations/2024/one.ts": component("One"),
    "nodes/Slack.credentials.ts": component("Slack"),
    "src/lost.ts": component("Lost"),
  };

  it.each(RECIPES)("%s says it of the files that a pattern matches", (id) => {
    const project = createProject({
      ...files,
      [CONFIG]: entryFiles("app/**", "db/migrations/**", "**/*.credentials.ts"),
    });
    const { rows } = project.query("--recipe", id, ...WITH_UNCERTAIN);
    expect(whyByFile(rows)).toEqual({
      "src/lost.ts": "file_not_imported",
      "app/page.tsx": "called_from_outside",
      "db/migrations/2024/one.ts": "called_from_outside",
      "nodes/Slack.credentials.ts": "called_from_outside",
    });
    expect(rows[0]).toMatchObject({
      file_path: "src/lost.ts",
      used: "possibly",
    });
    expect(rows.at(-1)).toMatchObject({ used: "unknown" });
  });

  it("reaches a project recipe, with one row for each file", () => {
    const project = createProject({
      ...files,
      [CONFIG]: entryFiles("db/**", "**/one.ts", "db/**", "app/**"),
      ".codemap/recipes/entries.sql":
        "SELECT f.path, e.rule FROM files f JOIN framework_entry_files e ON e.path = f.path ORDER BY f.path",
    });
    expect(project.query("--recipe", "entries").rows).toEqual([
      { path: "app/page.tsx", rule: "built-in" },
      { path: "db/migrations/2024/one.ts", rule: "setting" },
    ]);
  });

  it("names the patterns that match no file", () => {
    const project = createProject({ ...files, [CONFIG]: entryFiles("db/**") });
    const messageOf = (...args: string[]) =>
      project
        .query(...args)
        .stderr.split("\n")
        .filter((line) => line.startsWith('The "entryFiles"'));
    expect(messageOf("--recipe", "unimported-exports")).toEqual([]);

    project.write({ [CONFIG]: entryFiles("db/**", "old/**") });
    expect(messageOf("--recipe", "unimported-exports")).toEqual([
      'The "entryFiles" pattern "old/**" matches no indexed file. Fix or remove it in the Codemap config.',
    ]);
    project.write({ [CONFIG]: entryFiles("db/**", "old/**", "./app/**") });
    expect(messageOf("SELECT path FROM framework_entry_files")).toEqual([
      'The "entryFiles" patterns "./app/**", "old/**" match no indexed file. Fix or remove them in the Codemap config.',
    ]);
    expect(messageOf("SELECT path FROM files")).toEqual([]);
  });

  it("refreshes the next answer of the command line", () => {
    const project = createProject({ ...files, [CONFIG]: configWith({}) });
    const settings = () =>
      project
        .query("SELECT path FROM framework_entry_files WHERE rule = 'setting'")
        .rows.map(({ path }) => path);
    expect(settings()).toEqual([]);
    project.write({ [CONFIG]: entryFiles("db/**") });
    expect(settings()).toEqual(["db/migrations/2024/one.ts"]);
    project.write({ [CONFIG]: entryFiles("src/**") });
    expect(settings()).toEqual(["src/lost.ts"]);
  });
});

const UNEXPLAINED_SQL =
  "SELECT path AS file_path FROM files WHERE path GLOB '*/[ab].ts' AND path NOT IN (SELECT path FROM framework_entry_files) ORDER BY path";
const gates = [{ name: "Loaded", sql: UNEXPLAINED_SQL, level: "error" }];

describe.each<[string, (root: string) => Promise<Ask>]>([
  ["mcp", startMcp],
  ["http", startHttp],
])("a running codemap %s", (_name, start) => {
  const files = { "jobs/a.ts": "export const a = 1;\n", "src/b.ts": "" };
  const unexplained = async (ask: Ask) =>
    (JSON.parse(await ask("query", { sql: UNEXPLAINED_SQL })) as Row[]).map(
      (row) => row["file_path"],
    );

  it("follows the setting in the next answer and gate", async () => {
    const { root, write } = createProject({
      ...files,
      [CONFIG]: configWith({ gates }),
    });
    const ask = await start(root);
    const count = async () =>
      JSON.parse(await ask("gate", {})).gates[0].count as number;
    expect(await unexplained(ask)).toEqual(["jobs/a.ts", "src/b.ts"]);

    write({ [CONFIG]: configWith({ gates, entryFiles: ["jobs/**"] }) });
    expect(await unexplained(ask)).toEqual(["src/b.ts"]);
    write({ [CONFIG]: configWith({ gates, entryFiles: ["*.ts"] }) });
    expect(await count()).toBe(0);
    rmSync(join(root, CONFIG));
    expect(await unexplained(ask)).toEqual(["jobs/a.ts", "src/b.ts"]);
  }, 60_000);

  it("runs a changed config.ts again, and says when it is broken", async () => {
    const { root, write } = createProject({
      ...files,
      ".codemap/config.ts": "export default { entryFiles: [] };\n",
    });
    const ask = await start(root);
    expect(await unexplained(ask)).toEqual(["jobs/a.ts", "src/b.ts"]);
    write({
      ".codemap/config.ts":
        'export default () => ({ entryFiles: ["jobs", "lib"].map((folder) => `${folder}/**`) });\n',
    });
    expect(await unexplained(ask)).toEqual(["src/b.ts"]);
    write({ ".codemap/config.ts": "export default { entryFiles: 1 };\n" });
    expect(await ask("query", { sql: UNEXPLAINED_SQL })).toContain(
      "entryFiles",
    );
  }, 60_000);
});

describe("gate --base", () => {
  const files = { "jobs/a.ts": "export const a = 1;\n", "src/b.ts": "" };

  it("takes the setting of the merge base, and names the change", () => {
    const project = createProject({});
    initGitRepository(project.root);
    commitProjectFiles(project.root, "base", {
      ...files,
      [CONFIG]: configWith({ gates, entryFiles: ["jobs/**"] }),
    });
    gitRun(project.root, "switch", "-q", "-c", "change");
    commitProjectFiles(project.root, "head", {
      [CONFIG]: configWith({ gates, entryFiles: ["*.ts"] }),
    });

    const gate = (...args: string[]) =>
      JSON.parse(project.run("gate", "--json", ...args).stdout);
    expect(gate().gates[0]).toMatchObject({ count: 0 });
    const atBase = gate("--base", "main");
    expect(atBase.gates[0]).toMatchObject({
      count: 1,
      rows: [{ file_path: "src/b.ts" }],
    });
    expect(atBase.changes).toEqual({ gates: [], settings: ["entryFiles"] });
  });
});
