import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { resolveCodemapConfig } from "../config";
import type { CodemapUserConfig } from "../config";
import { fixtureGitEnv } from "../test-helpers/git-env";
import { canCreateSymlinks } from "../test/symlink-capable";
import { computeIndexFingerprint } from "./index-fingerprint";

function writeFixture(root: string, files: Record<string, string>): void {
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }
}

function initGit(root: string): void {
  const result = spawnSync("git", ["init", "-q"], {
    cwd: root,
    encoding: "utf8",
    env: fixtureGitEnv(),
  });
  expect(result.status, result.stderr).toBe(0);
}

function extractionFingerprint(
  root: string,
  config?: CodemapUserConfig,
): string {
  return computeIndexFingerprint(resolveCodemapConfig(root, config), "")
    .extraction;
}

/** Files the resolver reads, plus one mutation that must invalidate the index. */
const resolverInputChanges: {
  input: string;
  files: Record<string, string>;
  change: Record<string, string>;
  config?: CodemapUserConfig;
}[] = [
  {
    input: "an inherited tsconfig file",
    files: {
      "tsconfig.json": JSON.stringify({ extends: "./tsconfig.base.json" }),
      "tsconfig.base.json": JSON.stringify({
        compilerOptions: { paths: { "@local/*": ["./old/*"] } },
      }),
    },
    change: {
      "tsconfig.base.json": JSON.stringify({
        compilerOptions: { paths: { "@local/*": ["./new/*"] } },
      }),
    },
  },
  {
    input: "a transitively inherited tsconfig file",
    files: {
      "tsconfig.json": JSON.stringify({ extends: "./middle.json" }),
      "middle.json": JSON.stringify({ extends: "./tsconfig.base.json" }),
      "tsconfig.base.json": JSON.stringify({
        compilerOptions: { paths: { "@local/*": ["./old/*"] } },
      }),
    },
    change: {
      "tsconfig.base.json": JSON.stringify({
        compilerOptions: { paths: { "@local/*": ["./new/*"] } },
      }),
    },
  },
  {
    input: "an inherited file behind a commented tsconfig",
    files: {
      "tsconfig.json":
        '{\n  // Alias map lives in the base file.\n  "extends": "./tsconfig.base.json",\n}\n',
      "tsconfig.base.json": JSON.stringify({
        compilerOptions: { paths: { "@local/*": ["./old/*"] } },
      }),
    },
    change: {
      "tsconfig.base.json": JSON.stringify({
        compilerOptions: { paths: { "@local/*": ["./new/*"] } },
      }),
    },
  },
  {
    input: "a configured jsconfig and its inherited file",
    files: {
      "jsconfig.json": JSON.stringify({ extends: "./jsconfig.base.json" }),
      "jsconfig.base.json": JSON.stringify({
        compilerOptions: { paths: { "@local/*": ["./old/*"] } },
      }),
    },
    change: {
      "jsconfig.base.json": JSON.stringify({
        compilerOptions: { paths: { "@local/*": ["./new/*"] } },
      }),
    },
    config: { tsconfigPath: "jsconfig.json" },
  },
  {
    input: "a root package.json imports map",
    files: {
      "package.json": JSON.stringify({ imports: { "#target": "./a.ts" } }),
      "source.ts": "export const source = 1;",
    },
    change: {
      "package.json": JSON.stringify({ imports: { "#target": "./b.ts" } }),
    },
  },
  {
    input: "a root package.json self-reference name",
    files: {
      "package.json": JSON.stringify({ name: "fixture", exports: "./a.ts" }),
      "source.ts": "export const source = 1;",
    },
    change: {
      "package.json": JSON.stringify({ name: "renamed", exports: "./a.ts" }),
    },
  },
  {
    input: "a root package.json exports map",
    files: {
      "package.json": JSON.stringify({ name: "fixture", exports: "./a.ts" }),
      "source.ts": "export const source = 1;",
    },
    change: {
      "package.json": JSON.stringify({ name: "fixture", exports: "./b.ts" }),
    },
  },
  {
    input: "a root package.json main and module fields",
    files: {
      "package.json": JSON.stringify({ main: "./a.ts", module: "./a.ts" }),
      "source.ts": "export const source = 1;",
    },
    change: {
      "package.json": JSON.stringify({ main: "./b.ts", module: "./b.ts" }),
    },
  },
  {
    input: "a tsconfig base whose directory name starts with dots",
    files: {
      "tsconfig.json": JSON.stringify({ extends: "./..shared/base.json" }),
      "..shared/base.json": JSON.stringify({
        compilerOptions: { paths: { "@local/*": ["./old/*"] } },
      }),
    },
    change: {
      "..shared/base.json": JSON.stringify({
        compilerOptions: { paths: { "@local/*": ["./new/*"] } },
      }),
    },
  },
  {
    input: "a nested package.json imports map",
    files: {
      "package.json": JSON.stringify({}),
      "packages/nested/package.json": JSON.stringify({
        name: "nested",
        imports: { "#target": "./a.ts" },
      }),
      "packages/nested/source.ts": "export const source = 1;",
    },
    change: {
      "packages/nested/package.json": JSON.stringify({
        name: "nested",
        imports: { "#target": "./b.ts" },
      }),
    },
  },
  {
    input: "a manifest that becomes the nearest scope between computations",
    files: {
      "package.json": JSON.stringify({ name: "fixture" }),
      "src/source.ts": "export const source = 1;",
    },
    change: {
      "src/package.json": JSON.stringify({
        name: "inner",
        imports: { "#target": "./a.ts" },
      }),
    },
  },
];

describe("computeIndexFingerprint", () => {
  test("is stable for unchanged inputs", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-fingerprint-"));
    try {
      writeFixture(root, {
        "package.json": JSON.stringify({ name: "fixture" }),
        "tsconfig.json": JSON.stringify({}),
      });
      const first = extractionFingerprint(root);
      expect(extractionFingerprint(root)).toBe(first);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.each(resolverInputChanges)(
    "changes the extraction fingerprint when $input changes",
    (entry) => {
      const root = mkdtempSync(join(tmpdir(), "codemap-fingerprint-"));
      try {
        writeFixture(root, entry.files);
        const before = extractionFingerprint(root, entry.config);
        writeFixture(root, entry.change);
        expect(extractionFingerprint(root, entry.config)).not.toBe(before);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test("changes the extraction fingerprint when a nearest manifest above the root changes", () => {
    const parent = mkdtempSync(join(tmpdir(), "codemap-fingerprint-scope-"));
    const root = join(parent, "app");
    try {
      // No `.git` anywhere: resolution still reads the ancestor `imports` map,
      // so the walk that hashes it must not stop for a missing repository.
      writeFixture(parent, {
        "package.json": JSON.stringify({
          name: "monorepo",
          imports: { "#lib/*": "./app/old/*" },
        }),
      });
      writeFixture(root, { "source.ts": "export const source = 1;" });
      const before = extractionFingerprint(root);
      writeFixture(parent, {
        "package.json": JSON.stringify({
          name: "monorepo",
          imports: { "#lib/*": "./app/new/*" },
        }),
      });
      expect(extractionFingerprint(root)).not.toBe(before);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("ignores a manifest shadowed by the nearest scope of every importer", () => {
    const parent = mkdtempSync(join(tmpdir(), "codemap-fingerprint-shadow-"));
    const root = join(parent, "project");
    try {
      writeFixture(parent, {
        "package.json": JSON.stringify({
          name: "monorepo",
          exports: { ".": "./old.ts" },
        }),
      });
      // Every indexed file sits under `app/`, whose own manifest is the nearest
      // scope: the ancestor above can never supply `name` / `exports` to them.
      writeFixture(root, {
        "app/package.json": JSON.stringify({ name: "app", exports: "a.ts" }),
        "app/source.ts": "export const source = 1;",
      });
      const before = extractionFingerprint(root);
      writeFixture(parent, {
        "package.json": JSON.stringify({
          name: "renamed",
          exports: { ".": "./new.ts" },
        }),
      });
      expect(extractionFingerprint(root)).toBe(before);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("changes the extraction fingerprint when the nearest manifest is deleted", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-fingerprint-delete-"));
    try {
      writeFixture(root, {
        "src/package.json": JSON.stringify({
          name: "inner",
          imports: { "#target": "./a.ts" },
        }),
        "src/source.ts": "export const source = 1;",
      });
      const before = extractionFingerprint(root);
      rmSync(join(root, "src/package.json"));
      expect(extractionFingerprint(root)).not.toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("changes the extraction fingerprint when the nearest manifest is created", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-fingerprint-create-"));
    try {
      writeFixture(root, { "src/source.ts": "export const source = 1;" });
      const before = extractionFingerprint(root);
      writeFixture(root, {
        "src/package.json": JSON.stringify({
          name: "inner",
          imports: { "#target": "./a.ts" },
        }),
      });
      expect(extractionFingerprint(root)).not.toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reads a manifest above the repository root, past a `.git` file", () => {
    const parent = mkdtempSync(join(tmpdir(), "codemap-fingerprint-worktree-"));
    const root = join(parent, "app");
    try {
      writeFixture(parent, {
        "package.json": JSON.stringify({ name: "above", main: "./old.ts" }),
      });
      writeFixture(root, {
        // A worktree checkout records its gitdir in a file, not a directory.
        ".git": "gitdir: /elsewhere/.git/worktrees/app\n",
        "source.ts": "export const source = 1;",
      });
      const before = extractionFingerprint(root);
      writeFixture(parent, {
        "package.json": JSON.stringify({ name: "above", main: "./new.ts" }),
      });
      // `.git` says nothing about which manifest the resolver reads.
      expect(extractionFingerprint(root)).not.toBe(before);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("excludes dependency manifests when the root itself sits under node_modules", () => {
    const parent = mkdtempSync(
      join(tmpdir(), "codemap-fingerprint-dependency-"),
    );
    const root = join(parent, "node_modules", "app");
    try {
      writeFixture(parent, {
        "node_modules/package.json": JSON.stringify({
          name: "dependency-tree",
          imports: { "#dep": "./a.ts" },
        }),
        "node_modules/app/package.json": JSON.stringify({ name: "app" }),
        "node_modules/app/source.ts": "export const source = 1;",
      });
      const before = extractionFingerprint(root);
      // A manifest in the dependency tree above the root is not project state.
      writeFixture(parent, {
        "node_modules/package.json": JSON.stringify({
          name: "dependency-tree",
          imports: { "#dep": "./b.ts" },
        }),
      });
      expect(extractionFingerprint(root)).toBe(before);
      // The root's own manifest is, even though its path runs through it.
      writeFixture(root, {
        "package.json": JSON.stringify({ name: "renamed" }),
      });
      expect(extractionFingerprint(root)).not.toBe(before);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test.skipIf(!canCreateSymlinks())(
    "changes the extraction fingerprint when a linked workspace package config changes",
    () => {
      const root = mkdtempSync(join(tmpdir(), "codemap-fingerprint-"));
      try {
        writeFixture(root, {
          "tsconfig.json": JSON.stringify({ extends: "shared/base.json" }),
          "shared/package.json": JSON.stringify({ name: "shared" }),
          "shared/base.json": JSON.stringify({
            compilerOptions: { paths: { "@local/*": ["./old/*"] } },
          }),
        });
        mkdirSync(join(root, "node_modules"));
        symlinkSync(join(root, "shared"), join(root, "node_modules", "shared"));
        const before = extractionFingerprint(root);
        writeFixture(root, {
          "shared/base.json": JSON.stringify({
            compilerOptions: { paths: { "@local/*": ["./new/*"] } },
          }),
        });
        expect(extractionFingerprint(root)).not.toBe(before);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test("changes the extraction fingerprint when a tsconfig base outside the project root changes", () => {
    const parent = mkdtempSync(join(tmpdir(), "codemap-fingerprint-parent-"));
    const root = join(parent, "app");
    try {
      writeFixture(root, {
        "tsconfig.json": JSON.stringify({
          extends: "../base/tsconfig.base.json",
        }),
      });
      writeFixture(parent, {
        "base/tsconfig.base.json": JSON.stringify({
          compilerOptions: { paths: { "@local/*": ["./old/*"] } },
        }),
      });
      const before = extractionFingerprint(root);
      writeFixture(parent, {
        "base/tsconfig.base.json": JSON.stringify({
          compilerOptions: { paths: { "@local/*": ["./new/*"] } },
        }),
      });
      expect(extractionFingerprint(root)).not.toBe(before);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  const ignoredInputs: {
    input: string;
    files: Record<string, string>;
    change: Record<string, string>;
    config?: CodemapUserConfig;
  }[] = [
    {
      input: "a dependency manifest",
      files: {
        "package.json": JSON.stringify({ name: "fixture" }),
        "node_modules/dependency/package.json": JSON.stringify({
          name: "dependency",
          exports: "./a.ts",
        }),
      },
      change: {
        "node_modules/dependency/package.json": JSON.stringify({
          name: "dependency",
          exports: "./b.ts",
        }),
      },
    },
    {
      input: "a manifest in an excluded directory",
      files: {
        "package.json": JSON.stringify({ name: "fixture" }),
        "dist/package.json": JSON.stringify({ main: "./a.ts" }),
      },
      change: {
        "dist/package.json": JSON.stringify({ main: "./b.ts" }),
      },
    },
    {
      input: "a sibling jsconfig the resolver never reads",
      files: {
        "package.json": JSON.stringify({ name: "fixture" }),
        "jsconfig.json": JSON.stringify({
          compilerOptions: { paths: { "@local/*": ["./old/*"] } },
        }),
      },
      change: {
        "jsconfig.json": JSON.stringify({
          compilerOptions: { paths: { "@local/*": ["./new/*"] } },
        }),
      },
    },
    {
      input: "a manifest in a directory with no indexed file",
      files: {
        "src/source.ts": "export const source = 1;",
        "tools/package.json": JSON.stringify({
          name: "tools",
          main: "./a.ts",
        }),
      },
      change: {
        "tools/package.json": JSON.stringify({
          name: "tools",
          main: "./b.ts",
        }),
      },
      config: { include: ["**/*.ts"] },
    },
    {
      input: "a package.json field the resolver never reads",
      files: {
        "package.json": JSON.stringify({
          name: "fixture",
          version: "1.0.0",
          type: "module",
          scripts: { test: "bun test" },
          dependencies: { left: "1.0.0" },
          browser: "./a.ts",
        }),
        "source.ts": "export const source = 1;",
      },
      change: {
        "package.json": JSON.stringify({
          name: "fixture",
          version: "2.0.0",
          type: "commonjs",
          scripts: { test: "bun test --coverage" },
          dependencies: { left: "2.0.0" },
          browser: "./b.ts",
        }),
      },
    },
  ];

  test.each(ignoredInputs)(
    "keeps the extraction fingerprint when $input changes",
    (entry) => {
      const root = mkdtempSync(join(tmpdir(), "codemap-fingerprint-"));
      try {
        writeFixture(root, entry.files);
        const before = extractionFingerprint(root, entry.config);
        writeFixture(root, entry.change);
        expect(extractionFingerprint(root, entry.config)).toBe(before);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test("changes the extraction fingerprint when a gitignored manifest the resolver reads changes", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-fingerprint-"));
    try {
      writeFixture(root, {
        ".gitignore": "generated/\n",
        "package.json": JSON.stringify({ name: "fixture" }),
        "generated/package.json": JSON.stringify({
          name: "generated",
          exports: "./a.ts",
        }),
      });
      initGit(root);
      const before = extractionFingerprint(root);
      writeFixture(root, {
        "generated/package.json": JSON.stringify({
          name: "generated",
          exports: "./b.ts",
        }),
      });
      // Git does not list it; the resolver still reads it, so it is an input.
      expect(extractionFingerprint(root)).not.toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("discovers a manifest added between fingerprint computations", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-fingerprint-"));
    try {
      writeFixture(root, {
        "package.json": JSON.stringify({ name: "fixture" }),
      });
      initGit(root);
      const before = extractionFingerprint(root);
      writeFixture(root, {
        "packages/nested/package.json": JSON.stringify({
          name: "nested",
          imports: { "#target": "./a.ts" },
        }),
      });
      expect(extractionFingerprint(root)).not.toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("discovers a manifest added in a project without Git", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-fingerprint-"));
    try {
      writeFixture(root, {
        "package.json": JSON.stringify({ name: "fixture" }),
      });
      const before = extractionFingerprint(root);
      writeFixture(root, {
        "packages/nested/package.json": JSON.stringify({
          name: "nested",
          imports: { "#target": "./a.ts" },
        }),
      });
      expect(extractionFingerprint(root)).not.toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("changes the extraction fingerprint when a same-size edit keeps the mtime", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-fingerprint-"));
    try {
      writeFixture(root, {
        "package.json": JSON.stringify({
          name: "fixture",
          imports: { "#target": "./a.ts" },
        }),
      });
      const manifest = join(root, "package.json");
      const fixed = new Date("2024-01-01T00:00:00.000Z");
      utimesSync(manifest, fixed, fixed);
      const before = extractionFingerprint(root);
      const size = statSync(manifest).size;
      writeFixture(root, {
        "package.json": JSON.stringify({
          name: "fixture",
          imports: { "#target": "./b.ts" },
        }),
      });
      utimesSync(manifest, fixed, fixed);
      expect(statSync(manifest).size).toBe(size);
      expect(statSync(manifest).mtimeMs).toBe(fixed.getTime());
      // `cp -p` and a same-tick edit both look unchanged to `(mtime, size)`.
      expect(extractionFingerprint(root)).not.toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
