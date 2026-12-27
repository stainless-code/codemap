import { describe, expect, it } from "bun:test";
import {
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { diffRows } from "../diff-rows";
import { openCodemapDatabase } from "../sqlite-db";
import {
  commitProjectFiles,
  initGitRepository,
  writeProjectFiles,
} from "../test-helpers/git-repo";
import { tempDirs } from "../test-helpers/temp-dirs";

const makeFolder = tempDirs();

function runCli(project: string, ...args: string[]): void {
  const run = Bun.spawnSync(
    [
      process.execPath,
      join(import.meta.dir, "..", "index.ts"),
      "--root",
      project,
      ...args,
    ],
    { env: { ...process.env } },
  );
  expect(run.exitCode, run.stderr.toString()).toBe(0);
}

function buildRepo(commits: Record<string, string>[]) {
  const repo = makeFolder("codemap-base-index-");
  initGitRepository(repo);
  for (const files of commits) commitProjectFiles(repo, "change", files);
  return { repo, project: join(repo, "packages", "app") };
}

function linkDir(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  symlinkSync(from, to, process.platform === "win32" ? "junction" : "dir");
}

type Read = (sql: string) => object[];

function indexBothSides(
  project: string,
  ref: string,
): { base: Read; now: Read } {
  runCli(project, "changes", "--base", ref);
  const cache = join(project, ".codemap", "audit-cache");
  const databases = readdirSync(cache, {
    recursive: true,
    encoding: "utf8",
  }).filter((path) => path.endsWith(join(".codemap", "index.db")));
  expect(databases).toHaveLength(1);
  const reader =
    (path: string): Read =>
    (sql) => {
      const db = openCodemapDatabase(path, true);
      try {
        return db.query<object>(sql).all();
      } finally {
        db.close();
      }
    };
  return {
    base: reader(join(cache, databases[0]!)),
    now: reader(join(project, ".codemap", "index.db")),
  };
}

function compareDependencies(project: string, ref: string) {
  const { base, now } = indexBothSides(project, ref);
  const sql = "SELECT from_path, to_path FROM dependencies";
  return diffRows(base(sql), now(sql));
}

const PROJECTIONS: Record<string, string> = {
  files:
    "SELECT path, content_hash, size, line_count, language, is_barrel, has_side_effects FROM files ORDER BY path",
  dependencies:
    "SELECT from_path, to_path, kind FROM dependencies ORDER BY from_path, to_path",
  imports:
    "SELECT file_path, source, kind, resolved_path, specifiers, is_type_only, line_number, line_end FROM imports ORDER BY file_path, line_number, source",
  calls:
    "SELECT file_path, caller_name, caller_scope, callee_name, line_start, column_start, column_end, args_count, is_method_call, is_constructor_call, is_optional_chain, is_optional_member, callee_resolution_kind, provenance, this_is_static, (callee_symbol_id IS NOT NULL), (caller_symbol_id IS NOT NULL) FROM calls ORDER BY file_path, line_start, column_start, callee_name",
};

function expectSameAsCheckout(project: string): void {
  const { base, now } = indexBothSides(project, "HEAD");
  for (const sql of Object.values(PROJECTIONS)) {
    expect(base(sql)).toEqual(now(sql));
  }
}

const aliasBase = (targets: string) =>
  JSON.stringify({
    compilerOptions: { baseUrl: ".", paths: { "@app/*": [targets] } },
  });

describe("the base index of a clean checkout equals the index of the project", () => {
  it("sees the same imports at head and base when the tsconfig extends a file above the project", () => {
    const { project } = buildRepo([
      {
        "tsconfig.base.json": aliasBase("packages/app/src/*"),
        "packages/app/tsconfig.json":
          '{"extends":"../../tsconfig.base.json","compilerOptions":{}}\n',
        "packages/app/src/a.ts":
          'import { b } from "@app/b";\nexport const a = b;\n',
        "packages/app/src/b.ts": "export const b = 1;\n",
      },
    ]);
    expectSameAsCheckout(project);
  });

  it("follows an extends to a sibling folder", () => {
    const { project } = buildRepo([
      {
        "packages/config/base.json":
          '{"compilerOptions":{"baseUrl":"..","paths":{"@app/*":["app/src/*"]}}}\n',
        "packages/app/tsconfig.json":
          '{"extends":"../config/base.json","compilerOptions":{}}\n',
        "packages/app/src/a.ts":
          'import { b } from "@app/b";\nexport const a = b;\n',
        "packages/app/src/b.ts": "export const b = 1;\n",
      },
    ]);
    expectSameAsCheckout(project);
  });

  it("follows an extends array that reaches above the project", () => {
    const { project } = buildRepo([
      {
        "tsconfig.base.json": aliasBase("packages/app/src/*"),
        "packages/app/tsconfig.json":
          '{"extends":["./extra.json","../../tsconfig.base.json"],"compilerOptions":{}}\n',
        "packages/app/extra.json": '{"compilerOptions":{"target":"ES2022"}}\n',
        "packages/app/src/a.ts":
          'import { b } from "@app/b";\nexport const a = b;\n',
        "packages/app/src/b.ts": "export const b = 1;\n",
      },
    ]);
    expectSameAsCheckout(project);
  });

  it("follows a chain of two extends above the project", () => {
    const { project } = buildRepo([
      {
        "tsconfig.root.json": aliasBase("packages/app/src/*"),
        "tsconfig.base.json":
          '{"extends":"./tsconfig.root.json","compilerOptions":{}}\n',
        "packages/app/tsconfig.json":
          '{"extends":"../../tsconfig.base.json","compilerOptions":{}}\n',
        "packages/app/src/a.ts":
          'import { b } from "@app/b";\nexport const a = b;\n',
        "packages/app/src/b.ts": "export const b = 1;\n",
      },
    ]);
    expectSameAsCheckout(project);
  });

  it("builds the base index from the base commit's tsconfig above the project", () => {
    const appFiles = {
      "packages/app/tsconfig.json":
        '{"extends":"../../tsconfig.base.json","compilerOptions":{}}\n',
      "packages/app/src/a.ts":
        'import { b } from "@app/b";\nexport const a = b;\n',
      "packages/app/src/b.ts": "export const b = 1;\n",
    };
    const { project } = buildRepo([
      { ...appFiles, "tsconfig.base.json": aliasBase("packages/app/src/*") },
      {
        "tsconfig.base.json": aliasBase("packages/app/src2/*"),
        "packages/app/src2/b.ts": "export const b = 2;\n",
      },
    ]);
    expect(compareDependencies(project, "HEAD~1")).toEqual({
      added: [{ from_path: "src/a.ts", to_path: "src2/b.ts" }],
      removed: [{ from_path: "src/a.ts", to_path: "src/b.ts" }],
    });
  });

  it("ignores an alias that points outside the project on both sides", () => {
    const { project } = buildRepo([
      {
        "tsconfig.base.json": JSON.stringify({
          compilerOptions: {
            baseUrl: ".",
            paths: {
              "@shared/*": ["shared/*"],
              "@app/*": ["packages/app/src/*"],
            },
          },
        }),
        "packages/app/tsconfig.json":
          '{"extends":"../../tsconfig.base.json","compilerOptions":{}}\n',
        "shared/x.ts": "export const x = 1;\n",
        "packages/app/src/b.ts": "export const b = 1;\n",
        "packages/app/src/a.ts":
          'import { x } from "@shared/x";\nimport { b } from "@app/b";\nexport const a = x + b;\n',
      },
    ]);
    expectSameAsCheckout(project);
  });

  it("registry tsconfig extends at the root", () => {
    const { repo } = buildRepo([
      {
        ".gitignore": "node_modules/\n",
        "tsconfig.json":
          '{"extends":"@repo/tsconfig/base.json","compilerOptions":{}}\n',
        "src/a.ts": 'import { b } from "@/b";\nexport const a = b;\n',
        "src/b.ts": "export const b = 1;\n",
      },
    ]);
    writeProjectFiles(repo, {
      "node_modules/@repo/tsconfig/package.json":
        '{"name":"@repo/tsconfig","version":"1.0.0","exports":{"./base.json":"./base.json"}}\n',
    });
    writeProjectFiles(repo, {
      "node_modules/@repo/tsconfig/base.json":
        '{"compilerOptions":{"baseUrl":".","paths":{"@/*":["../../../src/*"]}}}\n',
    });
    expectSameAsCheckout(repo);
  });

  it("export-ignore and export-subst files match the work tree (#656)", () => {
    const { repo } = buildRepo([
      {
        ".gitignore": "node_modules/\n",
        ".gitattributes": "ignored.ts export-ignore\nid.ts export-subst\n",
        "ignored.ts": "export const ignored = 1;\n",
        "id.ts": 'export const id = "$Id$";\n',
        "src/a.ts": "export const a = 1;\n",
      },
    ]);
    expectSameAsCheckout(repo);
  });

  it("workspace tsconfig extends through a symlink at the root", () => {
    const { repo } = buildRepo([
      {
        ".gitignore": "node_modules/\n",
        "packages/tsconfig/package.json":
          '{"name":"@repo/tsconfig","version":"1.0.0","exports":{"./base.json":"./base.json"}}\n',
        "packages/tsconfig/base.json":
          '{"compilerOptions":{"baseUrl":".","paths":{"@/*":["../../src/*"]}}}\n',
        "tsconfig.json":
          '{"extends":"@repo/tsconfig/base.json","compilerOptions":{}}\n',
        "src/a.ts": 'import { b } from "@/b";\nexport const a = b;\n',
        "src/b.ts": "export const b = 1;\n",
      },
    ]);
    linkDir(
      join(repo, "packages", "tsconfig"),
      join(repo, "node_modules", "@repo", "tsconfig"),
    );
    expectSameAsCheckout(repo);
  });

  it("chain through a workspace package to a tracked root tsconfig", () => {
    const { repo } = buildRepo([
      {
        ".gitignore": "node_modules/\n",
        "tsconfig.base.json":
          '{"compilerOptions":{"baseUrl":".","paths":{"@/*":["src/*"]}}}\n',
        "packages/tsconfig/package.json":
          '{"name":"@repo/tsconfig","version":"1.0.0","exports":{"./base.json":"./base.json"}}\n',
        "packages/tsconfig/base.json":
          '{"extends":"../../tsconfig.base.json","compilerOptions":{}}\n',
        "tsconfig.json":
          '{"extends":"@repo/tsconfig/base.json","compilerOptions":{}}\n',
        "src/a.ts": 'import { b } from "@/b";\nexport const a = b;\n',
        "src/b.ts": "export const b = 1;\n",
      },
    ]);
    linkDir(
      join(repo, "packages", "tsconfig"),
      join(repo, "node_modules", "@repo", "tsconfig"),
    );
    expectSameAsCheckout(repo);
  });

  it("registry tsconfig extends hoisted above a subfolder project", () => {
    const { repo, project } = buildRepo([
      {
        ".gitignore": "node_modules/\n",
        "packages/app/tsconfig.json":
          '{"extends":"@repo/tsconfig/base.json","compilerOptions":{}}\n',
        "packages/app/src/a.ts":
          'import { b } from "@/b";\nexport const a = b;\n',
        "packages/app/src/b.ts": "export const b = 1;\n",
      },
    ]);
    writeProjectFiles(repo, {
      "node_modules/@repo/tsconfig/package.json":
        '{"name":"@repo/tsconfig","version":"1.0.0","exports":{"./base.json":"./base.json"}}\n',
    });
    writeProjectFiles(repo, {
      "node_modules/@repo/tsconfig/base.json":
        '{"compilerOptions":{"baseUrl":".","paths":{"@/*":["../../../packages/app/src/*"]}}}\n',
    });
    expectSameAsCheckout(project);
  });

  it("workspace import with exports to source", () => {
    const { repo } = buildRepo([
      {
        ".gitignore": "node_modules/\n",
        "packages/ui/package.json":
          '{"name":"@repo/ui","version":"1.0.0","exports":{".":"./src/index.ts"}}\n',
        "packages/ui/src/index.ts":
          "export function uiFn(): number { return 1; }\nexport const uiVal = 2;\n",
        "src/a.ts":
          'import { uiFn, uiVal } from "@repo/ui";\nexport const a = uiFn() + uiVal;\n',
      },
    ]);
    linkDir(
      join(repo, "packages", "ui"),
      join(repo, "node_modules", "@repo", "ui"),
    );
    expectSameAsCheckout(repo);
  });

  it("workspace import through a pnpm layout", () => {
    const { repo } = buildRepo([
      {
        ".gitignore": "node_modules/\n",
        "packages/ui/package.json":
          '{"name":"@repo/ui","version":"1.0.0","exports":{".":"./src/index.ts"}}\n',
        "packages/ui/src/index.ts":
          "export function uiFn(): number { return 1; }\n",
        "src/a.ts":
          'import { uiFn } from "@repo/ui";\nexport const a = uiFn();\n',
      },
    ]);
    const storeEntry = join(
      repo,
      "node_modules",
      ".pnpm",
      "@repo+ui@1.0.0",
      "node_modules",
      "@repo",
      "ui",
    );
    linkDir(join(repo, "packages", "ui"), storeEntry);
    linkDir(
      join(
        repo,
        "node_modules",
        ".pnpm",
        "@repo+ui@1.0.0",
        "node_modules",
        "@repo",
        "ui",
      ),
      join(repo, "node_modules", "@repo", "ui"),
    );
    expectSameAsCheckout(repo);
  });

  it("registry library import with types and calls", () => {
    const { repo } = buildRepo([
      {
        ".gitignore": "node_modules/\n",
        "src/a.ts":
          'import { libFn, Lib } from "left-lib";\nexport const a = libFn() + Lib.make();\n',
      },
    ]);
    writeProjectFiles(repo, {
      "node_modules/left-lib/package.json":
        '{"name":"left-lib","version":"1.0.0","main":"index.js","types":"index.d.ts","exports":{".":{"types":"./index.d.ts","default":"./index.js"}}}\n',
    });
    writeProjectFiles(repo, {
      "node_modules/left-lib/index.d.ts":
        "export declare function libFn(): number;\nexport declare class Lib { static make(): number; }\n",
    });
    writeProjectFiles(repo, {
      "node_modules/left-lib/index.js":
        "export function libFn() { return 1; }\nexport class Lib { static make() { return 2; } }\n",
    });
    expectSameAsCheckout(repo);
  });

  it("css import from a package", () => {
    const { repo } = buildRepo([
      {
        ".gitignore": "node_modules/\n",
        "src/local.css": ".local { color: blue; }\n",
        "src/a.ts":
          'import "ui-lib/styles.css";\nimport "./local.css";\nimport { lib } from "ui-lib";\nexport const a = lib;\n',
      },
    ]);
    writeProjectFiles(repo, {
      "node_modules/ui-lib/package.json":
        '{"name":"ui-lib","version":"1.0.0","exports":{"./styles.css":"./styles.css",".":"./index.js"},"main":"index.js"}\n',
    });
    writeProjectFiles(repo, {
      "node_modules/ui-lib/styles.css": ".btn { color: red; }\n",
    });
    writeProjectFiles(repo, {
      "node_modules/ui-lib/index.js": "export const lib = 1;\n",
    });
    expectSameAsCheckout(repo);
  });

  it("pnpm layout at the root with per-package node_modules", () => {
    const { repo } = buildRepo([
      {
        ".gitignore": "node_modules/\n",
        "packages/tsconfig/package.json":
          '{"name":"@repo/tsconfig","version":"1.0.0","exports":{"./base.json":"./base.json"}}\n',
        "packages/tsconfig/base.json":
          '{"compilerOptions":{"baseUrl":".","paths":{"@/*":["../../packages/app/src/*"]}}}\n',
        "packages/ui/package.json":
          '{"name":"@repo/ui","version":"1.0.0","exports":{".":"./src/index.ts"}}\n',
        "packages/ui/src/index.ts":
          "export function uiFn(): number { return 1; }\n",
        "packages/app/tsconfig.json":
          '{"extends":"@repo/tsconfig/base.json","compilerOptions":{}}\n',
        "packages/app/src/b.ts": "export const b = 1;\n",
        "packages/app/src/a.ts":
          'import { b } from "@/b";\nimport { uiFn } from "@repo/ui";\nimport { z } from "zod-fake";\nexport const a = b + uiFn() + z;\n',
      },
    ]);
    const appModules = join(repo, "packages", "app", "node_modules");
    linkDir(
      join(repo, "packages", "tsconfig"),
      join(appModules, "@repo", "tsconfig"),
    );
    linkDir(join(repo, "packages", "ui"), join(appModules, "@repo", "ui"));
    writeProjectFiles(repo, {
      "packages/app/node_modules/.pnpm/zod-fake@1.0.0/node_modules/zod-fake/package.json":
        '{"name":"zod-fake","version":"1.0.0","main":"index.js"}\n',
    });
    writeProjectFiles(repo, {
      "packages/app/node_modules/.pnpm/zod-fake@1.0.0/node_modules/zod-fake/index.js":
        "export const z = 1;\n",
    });
    linkDir(
      join(
        repo,
        "packages",
        "app",
        "node_modules",
        ".pnpm",
        "zod-fake@1.0.0",
        "node_modules",
        "zod-fake",
      ),
      join(appModules, "zod-fake"),
    );
    expectSameAsCheckout(repo);
  });

  it("unhoisted npm tsconfig package in the project's own node_modules", () => {
    const { repo } = buildRepo([
      {
        ".gitignore": "node_modules/\n",
        "packages/app/tsconfig.json":
          '{"extends":"@repo/tsconfig/base.json","compilerOptions":{}}\n',
        "packages/app/src/a.ts":
          'import { b } from "@/b";\nexport const a = b;\n',
        "packages/app/src/b.ts": "export const b = 1;\n",
      },
    ]);
    writeProjectFiles(repo, {
      "packages/app/node_modules/@repo/tsconfig/package.json":
        '{"name":"@repo/tsconfig","version":"1.0.0","exports":{"./base.json":"./base.json"}}\n',
    });
    writeProjectFiles(repo, {
      "packages/app/node_modules/@repo/tsconfig/base.json":
        '{"compilerOptions":{"baseUrl":".","paths":{"@/*":["../../../src/*"]}}}\n',
    });
    expectSameAsCheckout(repo);
  });

  it("resolves a workspace package moved in the repository from its base place", () => {
    const { repo } = buildRepo([
      {
        ".gitignore": "node_modules/\n",
        "packages/ui-old/package.json":
          '{"name":"@repo/ui","version":"1.0.0","exports":{".":"./src/index.ts"}}\n',
        "packages/ui-old/src/index.ts":
          "export function uiFn(): number { return 1; }\n",
        "src/a.ts":
          'import { uiFn } from "@repo/ui";\nexport const a = uiFn();\n',
      },
    ]);
    const uiLink = join(repo, "node_modules", "@repo", "ui");
    linkDir(join(repo, "packages", "ui-old"), uiLink);
    renameSync(
      join(repo, "packages", "ui-old"),
      join(repo, "packages", "ui-new"),
    );
    commitProjectFiles(repo, "move ui");
    rmSync(uiLink, { force: true });
    linkDir(join(repo, "packages", "ui-new"), uiLink);

    expect(compareDependencies(repo, "HEAD~1")).toEqual({
      added: [
        { from_path: "src/a.ts", to_path: "packages/ui-new/src/index.ts" },
      ],
      removed: [
        { from_path: "src/a.ts", to_path: "packages/ui-old/src/index.ts" },
      ],
    });
  });
});
