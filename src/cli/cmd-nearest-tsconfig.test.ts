import { afterAll, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const indexTs = join(import.meta.dir, "..", "index.ts");
const roots: string[] = [];

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function run(root: string, command: string, ...args: string[]) {
  const proc = Bun.spawnSync([command, ...args], {
    cwd: root,
    env: process.env,
  });
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
  return { out: proc.stdout.toString(), err: proc.stderr.toString() };
}

function codemap(root: string, ...args: string[]) {
  return run(root, process.execPath, indexTs, "--root", root, ...args);
}

function write(root: string, path: string, content: string | object): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(
    join(root, path),
    typeof content === "string" ? content : JSON.stringify(content),
  );
}

function commit(root: string): void {
  run(root, "git", "add", "-A");
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  run(root, "git", ...identity, "commit", "-qm", "c", "--allow-empty");
}

function project(files: Record<string, string | object>): string {
  const root = mkdtempSync(join(tmpdir(), "codemap-tsconfig-"));
  roots.push(root);
  run(root, "git", "init", "-q", "-b", "main");
  write(root, ".gitignore", ".codemap/\n");
  for (const [path, content] of Object.entries(files)) {
    write(root, path, content);
  }
  commit(root);
  return root;
}

function targets(root: string, ...options: string[]): Record<string, string> {
  const rows = JSON.parse(
    codemap(
      root,
      "query",
      "--json",
      ...options,
      "SELECT file_path, source, resolved_path FROM imports ORDER BY 1, 2",
    ).out,
  ) as { file_path: string; source: string; resolved_path: string }[];
  return Object.fromEntries(
    rows.map((row) => [`${row.file_path} ${row.source}`, row.resolved_path]),
  );
}

function coverage(root: string) {
  const [row] = JSON.parse(
    codemap(
      root,
      "query",
      "--json",
      "SELECT value FROM meta WHERE key = 'resolution_coverage'",
    ).out,
  ) as { value: string }[];
  return JSON.parse(row!.value) as object;
}

const alias = (target: string) => ({
  compilerOptions: { paths: { "@/*": [target] } },
});
const USE = 'import { util } from "@/util";\nexport const x = util;\n';
const UTIL = "export const util = 1;\n";

const twoApps = {
  "apps/web/tsconfig.json": alias("./src/*"),
  "apps/web/src/util.ts": UTIL,
  "apps/web/src/page.ts": USE,
  "apps/api/tsconfig.json": alias("./lib/*"),
  "apps/api/lib/util.ts": UTIL,
  "apps/api/lib/server.ts": USE,
};

it("gives each app its own meaning of an alias", () => {
  const root = project(twoApps);
  const expected = {
    "apps/api/lib/server.ts @/util": "apps/api/lib/util.ts",
    "apps/web/src/page.ts @/util": "apps/web/src/util.ts",
  };
  expect(targets(root)).toEqual(expected);
  expect(targets(root, "--ephemeral")).toEqual(expected);

  write(root, "apps/web/src/other.ts", USE);
  codemap(root, "--files", "apps/web/src/other.ts");
  expect(targets(root)["apps/web/src/other.ts @/util"]).toBe(
    "apps/web/src/util.ts",
  );
}, 60_000);

it("prefers a configured tsconfigPath for every file", () => {
  const root = project({
    ...twoApps,
    "tsconfig.all.json": alias("./apps/web/src/*"),
    ".codemap/config.json": { tsconfigPath: "tsconfig.all.json" },
  });
  expect(Object.values(targets(root))).toEqual([
    "apps/web/src/util.ts",
    "apps/web/src/util.ts",
  ]);
  write(root, ".codemap/config.json", { tsconfigPath: null });
  expect(Object.values(targets(root))).toEqual([null, null] as never);
}, 60_000);

it("follows a new, changed and deleted tsconfig and the ones it extends", () => {
  const root = project({
    "config/base.json": {
      compilerOptions: { paths: { "@/*": ["${configDir}/src/*"] } },
    },
    "apps/web/src/util.ts": UTIL,
    "apps/web/new/util.ts": UTIL,
    "apps/web/src/page.ts": USE,
  });
  const target = () => targets(root)["apps/web/src/page.ts @/util"];
  expect(target()).toBeNull();
  write(root, "apps/web/tsconfig.json", { extends: "../../config/base" });
  expect(target()).toBe("apps/web/src/util.ts");
  commit(root);
  expect(target()).toBe("apps/web/src/util.ts");
  write(root, "config/base.json", {
    compilerOptions: { paths: { "@/*": ["${configDir}/new/*"] } },
  });
  expect(target()).toBe("apps/web/new/util.ts");
  rmSync(join(root, "apps/web/tsconfig.json"));
  expect(target()).toBeNull();
}, 60_000);

it("follows a referenced tsconfig, and its changes", () => {
  const root = project({
    "apps/web/tsconfig.json": {
      files: [],
      references: [{ path: "./tsconfig.app.json" }],
    },
    "apps/web/tsconfig.app.json": { include: ["src"], ...alias("./src/*") },
    "apps/web/src/util.ts": UTIL,
    "apps/web/new/util.ts": UTIL,
    "apps/web/src/page.ts": USE,
  });
  const target = () => targets(root)["apps/web/src/page.ts @/util"];
  expect(target()).toBe("apps/web/src/util.ts");
  write(root, "apps/web/tsconfig.app.json", {
    include: ["src"],
    ...alias("./new/*"),
  });
  expect(target()).toBe("apps/web/new/util.ts");
}, 60_000);

it("keeps the alias in files outside include and in plain JavaScript", () => {
  const root = project({
    "app/tsconfig.json": { include: ["src"], ...alias("./src/*") },
    "app/src/util.ts": UTIL,
    "app/src/plain.js": USE,
    "app/test/page.test.ts": USE,
  });
  expect(targets(root)).toEqual({
    "app/src/plain.js @/util": "app/src/util.ts",
    "app/test/page.test.ts @/util": "app/src/util.ts",
  });
}, 60_000);

it.each([
  ["extends a package that isn't installed", { extends: "@repo/cfg/a.json" }],
  ["references a missing folder", { references: [{ path: "./gone" }] }],
])(
  "resolves aliases and relative imports when a tsconfig %s",
  (_name, broken) => {
    const root = project({
      "app/tsconfig.json": { ...broken, ...alias("./src/*") },
      "app/src/util.ts": UTIL,
      "app/src/page.ts": `import "./util";\n${USE}`,
    });
    expect(targets(root)).toEqual({
      "app/src/page.ts ./util": "app/src/util.ts",
      "app/src/page.ts @/util": "app/src/util.ts",
    });
  },
  60_000,
);

it("counts an alias that leads nowhere as unresolved and warns", () => {
  const names = ["a", "b", "c", "d", "e"];
  const root = project({
    "apps/web/tsconfig.json": alias("./src/*"),
    "apps/web/src/page.ts": `import "react";\n${names
      .map((name) => `import "@/${name}";\n`)
      .join("")}`,
    "apps/web/src/lonely.ts": "export const lonely = 1;\n",
  });
  codemap(root, "--full");
  expect(coverage(root)).toMatchObject({
    resolved: 0,
    external: 1,
    unresolved: 5,
  });
  expect(
    codemap(root, "affected", "apps/web/src/lonely.ts", "--json").err,
  ).toContain("5 of 5 local import specifiers");
}, 60_000);

it("finds the tests of a changed and of a deleted file through an app's alias", () => {
  const root = project({
    ...twoApps,
    "apps/web/src/page.test.ts": 'import { x } from "@/page";\nvoid x;\n',
    "apps/api/lib/server.test.ts": 'import { x } from "@/server";\nvoid x;\n',
  });
  const affected = () => {
    const result = codemap(root, "affected", "apps/web/src/util.ts", "--json");
    const rows = JSON.parse(result.out) as { test_path: string }[];
    return rows.map((row) => row.test_path);
  };
  codemap(root, "--full");
  expect(affected()).toEqual(["apps/web/src/page.test.ts"]);
  rmSync(join(root, "apps/web/src/util.ts"));
  expect(affected()).toEqual(["apps/web/src/page.test.ts"]);
}, 60_000);

it("resolves an app's aliases at a base too", () => {
  const root = project({
    ...twoApps,
    ".gitignore": ".codemap/index.*\n.codemap/audit-cache/\n",
    ".codemap/config.json": JSON.stringify({
      gates: [
        {
          name: "new dependencies",
          sql: "SELECT from_path, to_path FROM dependencies",
          scope: "introduced",
          level: "warning",
        },
      ],
    }),
  });
  write(root, "apps/web/src/extra.ts", USE);
  commit(root);
  const { gates } = JSON.parse(
    codemap(root, "gate", "--base", "HEAD~1", "--json").out,
  ) as { gates: { rows: object[] }[] };
  expect(gates).toMatchObject([
    {
      rows: [
        { from_path: "apps/web/src/extra.ts", to_path: "apps/web/src/util.ts" },
      ],
    },
  ]);
}, 60_000);
