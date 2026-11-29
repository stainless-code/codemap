import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { resolveCodemapConfig } from "../config";
import type { CodemapUserConfig } from "../config";
import { canCreateSymlinks } from "../test/symlink-capable";
import { computeIndexFingerprint } from "./index-fingerprint";

function writeFixture(root: string, files: Record<string, string>): void {
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }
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
    },
    change: {
      "package.json": JSON.stringify({ imports: { "#target": "./b.ts" } }),
    },
  },
  {
    input: "a root package.json self-reference name",
    files: {
      "package.json": JSON.stringify({ name: "fixture", exports: "./a.ts" }),
    },
    change: {
      "package.json": JSON.stringify({ name: "renamed", exports: "./a.ts" }),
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
    },
    change: {
      "packages/nested/package.json": JSON.stringify({
        name: "nested",
        imports: { "#target": "./b.ts" },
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

  const ignoredInputs: {
    input: string;
    files: Record<string, string>;
    change: Record<string, string>;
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
  ];

  test.each(ignoredInputs)(
    "keeps the extraction fingerprint when $input changes",
    (entry) => {
      const root = mkdtempSync(join(tmpdir(), "codemap-fingerprint-"));
      try {
        writeFixture(root, entry.files);
        const before = extractionFingerprint(root);
        writeFixture(root, entry.change);
        expect(extractionFingerprint(root)).toBe(before);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
