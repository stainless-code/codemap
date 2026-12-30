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

const rulesByFile = (rows: Row[]) =>
  Object.fromEntries(rows.map((row) => [row["file_path"], row["entry_rule"]]));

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

  it.each(RECIPES)("%s marks the files and lists them last", (id) => {
    const { rows } = createProject(files).query("--recipe", id);
    const marked = rows.map((row) => row["is_entry_file"]);
    expect(marked).toEqual(marked.toSorted());
    expect(rulesByFile(rows)).toEqual({
      ...Object.fromEntries(Object.keys(others).map((file) => [file, null])),
      ...Object.fromEntries(
        Object.keys(entries).map((file) => [file, "built-in"]),
      ),
    });
    if (id === "exported-functions-without-callers") {
      expect(new Set(rows.map((row) => row["coverage_pct"]))).toEqual(
        new Set([null]),
      );
    }
  });
});

const SCANNED = [
  "api/ping.get.ts",
  "routes/users/[id].mts",
  "middleware/auth.js",
  "plugins/log.tsx",
  "tasks/clean.cjs",
  "modules/own/index.mjs",
];
const inFolder = (folder: string, files = SCANNED) =>
  files.map((file) => `${folder}${file}`);
const withPackage = (name: string) =>
  JSON.stringify({ devDependencies: { [name]: "1.0.0" } });

describe("the folders that Nitro scans", () => {
  const listed = (files: Record<string, string>, code: readonly string[]) => {
    const project = createProject({
      ...Object.fromEntries(code.map((file) => [file, "register();\n"])),
      ...files,
    });
    return {
      ...project,
      unreached: () =>
        project
          .query("--recipe", "unreached-files", "--params", "row_limit=-1")
          .rows.map((row) => row["file_path"])
          .toSorted(),
    };
  };

  it("are those of the package that has Nitro", () => {
    const loaded = [
      ...inFolder("apps/three/server/"),
      ...inFolder("apps/two/", [...SCANNED, "utils/sum.ts"]),
      ...inFolder("apps/two/server/", [...SCANNED, "utils/sum.ts"]),
      ...inFolder("apps/config-only/server/"),
      ...inFolder("apps/nuxt/server/", [...SCANNED, "utils/sum.ts"]),
    ];
    const unused = [
      ...inFolder("server/"),
      ...inFolder("apps/plain/server/"),
      ...inFolder("apps/three/"),
      ...inFolder("apps/nuxt/"),
      "apps/three/server/lib/old.ts",
      "apps/three/server/utils/sum.ts",
      "apps/two/lib/routes/old.ts",
    ];
    const { unreached } = listed(
      {
        "package.json": "{}",
        "apps/plain/package.json": withPackage("vite"),
        "apps/three/package.json": withPackage("nitro"),
        "apps/three/vite.config.ts":
          'import { nitro } from "nitro/vite";\nexport default { plugins: [nitro()] };\n',
        "apps/two/package.json": withPackage("nitropack"),
        "apps/config-only/package.json": "{}",
        "apps/config-only/nitro.config.ts": "export default {};\n",
        "apps/nuxt/package.json": "{}",
        "apps/nuxt/nuxt.config.ts": "export default {};\n",
      },
      [...loaded, ...unused],
    );
    expect(unreached()).toEqual(unused.toSorted());
  });

  it.each([
    [
      "nitro.config.ts",
      'import { defineConfig } from "nitro";\nexport default defineConfig({ serverDir: "./backend", output: { serverDir: "other" } });\n',
      ["backend/"],
    ],
    [
      "nitro.config.mjs",
      'export default { srcDir: "backend" };\n',
      ["backend/"],
    ],
    [
      "nitro.config.ts",
      "export default { serverDir: `backend/` } satisfies NitroConfig;\n",
      ["backend/"],
    ],
    ["nitro.config.cjs", 'module.exports = { serverDir: "." };\n', [""]],
    [
      "nitro.config.ts",
      'export default { srcDir: "backend", scanDirs: ["../other", "more"] };\n',
      ["backend/", "other/", "backend/more/"],
    ],
    [
      "nitro.config.ts",
      'export default { scanDirs: ["./other"] };\n',
      ["server/", "other/"],
    ],
    [
      "vite.config.ts",
      'export default defineConfig(({ mode }) => ({ plugins: [vue(), nitro({ preset: mode, serverDir: "./backend" })] }));\n',
      ["backend/"],
    ],
    [
      "vite.config.ts",
      'export default defineConfig({ plugins: [nitro()], nitro: { serverDir: "backend" } });\n',
      ["backend/"],
    ],
    [
      "nitro.config.ts",
      'const config = { serverDir: "backend" };\nexport default config;\n',
      ["backend/"],
    ],
    [
      "nitro.config.ts",
      'export default { serverDir: "backend" } as NitroConfig;\n',
      ["backend/"],
    ],
    [
      "nitro.config.ts",
      'const options = { serverDir: "backend" } as const;\nconst config = defineConfig(options);\nexport default config;\n',
      ["backend/"],
    ],
    [
      "vite.config.ts",
      'export default defineConfig(() => {\n  const opts = { serverDir: "backend" };\n  return { plugins: [nitro(opts)] };\n});\n',
      ["backend/"],
    ],
    [
      "vite.config.ts",
      'const opts = { serverDir: "backend" };\nfunction other() {\n  const opts = { serverDir: "other" };\n}\nexport default { plugins: [nitro(opts)] };\n',
      ["server/"],
    ],
    [
      "nitro.config.ts",
      "const a = b;\nconst b = a;\nexport default a;\n",
      ["server/"],
    ],
    [
      "nitro.config.ts",
      "export default { serverDir: process.env.FOLDER };\n",
      ["server/"],
    ],
    [
      "vite.config.ts",
      'export default { build: { serverDir: "backend" } };\n',
      ["server/"],
    ],
  ])("follow %s: %s", (config, text, folders) => {
    const all = ["", "server/", "backend/", "backend/more/", "other/"];
    const inApp = (folder: string) => `app/${folder}plugins/log.ts`;
    const { unreached } = listed(
      { "app/package.json": withPackage("nitro"), [`app/${config}`]: text },
      all.map(inApp),
    );
    expect(unreached()).toEqual(
      all
        .filter((folder) => !folders.includes(folder))
        .map(inApp)
        .toSorted(),
    );
  });

  it("are those that one of two configs names", () => {
    const { unreached } = listed(
      {
        "package.json": withPackage("nitro"),
        "nitro.config.ts": 'export default { serverDir: "backend" };\n',
        "vite.config.ts": "export default { plugins: [nitro()] };\n",
      },
      ["backend/plugins/log.ts", "server/plugins/log.ts"],
    );
    expect(unreached()).toEqual(["server/plugins/log.ts"]);
  });

  it("are found for a Vite app whose workspace declares Nitro", () => {
    const { unreached } = listed(
      {
        "package.json": withPackage("nitro"),
        "apps/web/package.json": "{}",
        "apps/web/vite.config.ts": "export default { plugins: [nitro()] };\n",
        "apps/other/package.json": "{}",
        "apps/other/vite.config.ts": "export default { plugins: [vue()] };\n",
      },
      ["apps/web/server/plugins/log.ts", "apps/other/server/plugins/log.ts"],
    );
    expect(unreached()).toEqual(["apps/other/server/plugins/log.ts"]);
  });

  it.each([
    ["a member chain", `a${".b".repeat(14_000)}`],
    ["minus signs", `${"- ".repeat(14_000)}1`],
  ])("are found beside %s that nests very deep", (_name, code) => {
    const { unreached } = listed(
      {
        "package.json": withPackage("nitro"),
        "vite.config.ts": `export default { plugins: [nitro({ serverDir: "backend", srcDir: ${code} })] };\n`,
      },
      ["backend/plugins/log.ts", "server/plugins/log.ts"],
    );
    expect(unreached()).toEqual(["server/plugins/log.ts"]);
  });

  it("follow a config that changes", () => {
    const config = (folder: string) => ({
      "nitro.config.ts": `export default { serverDir: "${folder}" };\n`,
    });
    const { write, unreached, root } = listed(
      { "package.json": withPackage("nitro"), ...config("one") },
      ["one/plugins/log.ts", "two/plugins/log.ts", "server/plugins/log.ts"],
    );
    expect(unreached()).toEqual([
      "server/plugins/log.ts",
      "two/plugins/log.ts",
    ]);
    write(config("two"));
    expect(unreached()).toEqual([
      "one/plugins/log.ts",
      "server/plugins/log.ts",
    ]);
    rmSync(join(root, "nitro.config.ts"));
    expect(unreached()).toEqual(["one/plugins/log.ts", "two/plugins/log.ts"]);
  });

  it("mark the exports of their files", () => {
    const { rows } = createProject({
      "package.json": withPackage("nitro"),
      "server/plugins/log.ts": component("Log"),
      "lib/lost.ts": component("Lost"),
    }).query("--recipe", "unimported-exports");
    expect(rulesByFile(rows)).toEqual({
      "lib/lost.ts": null,
      "server/plugins/log.ts": "built-in",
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

  it.each(RECIPES)("%s marks the files that a pattern matches", (id) => {
    const project = createProject({
      ...files,
      [CONFIG]: entryFiles("app/**", "db/migrations/**", "**/*.credentials.ts"),
    });
    const { rows } = project.query("--recipe", id);
    expect(rulesByFile(rows)).toEqual({
      "src/lost.ts": null,
      "app/page.tsx": "built-in",
      "db/migrations/2024/one.ts": "setting",
      "nodes/Slack.credentials.ts": "setting",
    });
    expect(rows[0]).toMatchObject({
      file_path: "src/lost.ts",
      is_entry_file: 0,
    });
    expect(rows.at(-1)).toMatchObject({ is_entry_file: 1 });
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
