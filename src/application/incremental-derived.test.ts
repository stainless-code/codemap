import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveCodemapConfig } from "../config";
import { configureResolver } from "../resolver";
import { initCodemap } from "../runtime";
import { openCodemapDatabase } from "../sqlite-db";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { runCodemapIndex } from "./run-index";

installCodemapTestTeardown();

for (const mode of ["incremental", "files"] as const) {
  test(`${mode}: recipes refresh cycles, barrel chains and added/deleted references and late imports, re-exports and dynamic imports; matches full`, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "derived-refresh-")));
    const db = openCodemapDatabase(":memory:");
    const put = (path: string, source: string) =>
      writeFileSync(join(root, path), source);
    const git = (...args: string[]) => {
      const env = Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) => !key.startsWith("GIT_") && !key.startsWith("HUSKY"),
        ),
      );
      const result = spawnSync("git", args, { cwd: root, env });
      if (result.status !== 0) throw new Error(result.stderr.toString());
    };
    const recipe = (id: string, ...params: string[]) =>
      db
        .query<Record<string, unknown>>(
          readFileSync(
            new URL(`../../templates/recipes/${id}.sql`, import.meta.url),
            "utf8",
          ),
        )
        .all(...params);
    const chains = () =>
      db
        .query<Record<string, unknown>>(
          "SELECT from_file, from_name, to_file, to_name, hops, truncated FROM re_export_chains ORDER BY hops DESC, from_file, from_name",
        )
        .all();
    const snapshot = () => ({
      bindings: db
        .query<Record<string, unknown>>(
          `SELECT r.file_path, r.line_start, r.column_start, r.name, r.kind,
        s.file_path AS target_file, s.name AS target_name, s.line_start AS target_line,
        b.resolution_kind, b.is_external FROM bindings b
        JOIN "references" r ON r.id=b.reference_id LEFT JOIN symbols s ON s.id=b.resolved_symbol_id
        ORDER BY r.file_path, r.line_start, r.column_start, r.kind`,
        )
        .all(),
      imports: db
        .query<{
          file_path: string;
          source: string;
          resolved_path: string | null;
        }>(
          "SELECT file_path, source, resolved_path FROM imports ORDER BY file_path, line_number",
        )
        .all(),
      dynamicImports: db
        .query(
          "SELECT file_path, source_text, resolved_path FROM dynamic_imports ORDER BY file_path, line_start",
        )
        .all(),
      dependencies: db
        .query(
          "SELECT from_path, to_path, kind FROM dependencies ORDER BY from_path, to_path, kind",
        )
        .all(),
      cycles: recipe("circular-imports"),
      chains: chains(),
    });
    const update = async (...files: string[]) => {
      await runCodemapIndex(db, { mode, files, quiet: true });
    };
    try {
      git("init", "-q");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test");
      git("config", "commit.gpgsign", "false");
      put(".gitignore", ".codemap/\n");
      put("a.ts", "export const value = 1;\n");
      put("b.ts", "import { value } from './a';\nexport const b = value;\n");
      put("barrel.ts", "export { value } from './a';\n");
      put("outer.ts", "export { value } from './barrel';\n");
      put(
        "consumer.ts",
        "import { value } from './outer';\nexport const result = value;\n",
      );
      put("other.ts", "export const value = 2;\n");
      put(
        "tsconfig.json",
        JSON.stringify({ compilerOptions: { paths: { "@local/*": ["./*"] } } }),
      );
      put(
        "late-consumer.ts",
        "import { late } from './late';\nimport { late as aliased } from '@local/late';\nimport external from 'missing-package';\nexport const result = [late, aliased, external];\n",
      );
      mkdirSync(join(root, "lib"));
      put("lib/index.ts", "export const value = 1;\n");
      put(
        "package.json",
        JSON.stringify({ imports: { "#late": "./late.ts" } }),
      );
      put(
        "resolution-consumer.ts",
        "import { value } from './lib';\nimport { late } from '#late';\nexport const result = [value, late];\n",
      );
      put("late-barrel.ts", "export * from './late';\n");
      put(
        "loader.ts",
        "import './a';\nexport const load = () => import('./late');\n",
      );
      put(
        "precedence.ts",
        "export * from './lib';\nexport const load = () => import('./lib');\n",
      );
      put(
        "barrel-consumer.ts",
        "import { late } from './late-barrel';\nexport const result = late;\n",
      );
      git("add", ".");
      git("commit", "-qm", "fixture");
      initCodemap(resolveCodemapConfig(root, { include: ["**/*.ts"] }));
      configureResolver(root, join(root, "tsconfig.json"));
      await runCodemapIndex(db, { mode: "full", quiet: true });
      expect(recipe("circular-imports")).toEqual([]);
      put("a.ts", "import { b } from './b';\nexport const value = b;\n");
      await update("a.ts");
      expect(recipe("circular-imports")).toHaveLength(2);
      put("a.ts", "export const value = 3;\n");
      await update("a.ts");
      expect(recipe("circular-imports")).toEqual([]);
      // Unchanged importers must bind to the replacement symbol id.
      expect(recipe("find-symbol-references", "value", "a.ts")).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ file_path: "b.ts" }),
          expect.objectContaining({ file_path: "consumer.ts" }),
        ]),
      );
      put(
        "b.ts",
        "import { value } from './a';\nexport const b = value + value;\n",
      );
      await update("b.ts");
      expect(
        recipe("find-symbol-references", "value", "a.ts").filter(
          (r) => r.file_path === "b.ts" && r.line_start === 2,
        ),
      ).toHaveLength(2);
      put("b.ts", "export const b = 0;\n");
      await update("b.ts");
      expect(
        recipe("find-symbol-references", "value", "a.ts").filter(
          (r) => r.file_path === "b.ts" && r.line_start === 2,
        ),
      ).toHaveLength(0);
      put("barrel.ts", "export { value } from './other';\n");
      await update("barrel.ts");
      expect(chains().filter((row) => row.to_file === "other.ts")).toEqual([
        expect.objectContaining({
          from_file: "outer.ts",
          to_file: "other.ts",
          hops: 2,
        }),
        expect.objectContaining({
          from_file: "barrel.ts",
          to_file: "other.ts",
          hops: 1,
        }),
      ]);
      expect(recipe("find-symbol-references", "value", "other.ts")).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ file_path: "consumer.ts" }),
        ]),
      );
      put("a.ts", "import { b } from './b';\nexport const value = b;\n");
      put(
        "b.ts",
        "import { value } from './a';\nexport const b = value + 0;\n",
      );
      await update("a.ts", "b.ts");
      expect(snapshot().imports).toContainEqual({
        file_path: "late-consumer.ts",
        source: "./late",
        resolved_path: null,
      });
      const resolutionImports = () =>
        snapshot().imports.filter(
          (row) => row.file_path === "resolution-consumer.ts",
        );
      expect(resolutionImports()).toEqual([
        {
          file_path: "resolution-consumer.ts",
          source: "./lib",
          resolved_path: "lib/index.ts",
        },
        {
          file_path: "resolution-consumer.ts",
          source: "#late",
          resolved_path: null,
        },
      ]);
      put("late.ts", "export const late = 1;\n");
      put("lib.ts", "export const value = 2;\n");
      git("add", "late.ts", "lib.ts");
      git("commit", "-qm", "add late module");
      await update("late.ts", "lib.ts");
      const refreshedResolution = resolutionImports();
      expect(snapshot().imports).toContainEqual({
        file_path: "late-consumer.ts",
        source: "./late",
        resolved_path: "late.ts",
      });
      expect(snapshot().imports).toContainEqual({
        file_path: "late-consumer.ts",
        source: "@local/late",
        resolved_path: "late.ts",
      });
      const withCycle = snapshot();
      await runCodemapIndex(db, { mode: "full", quiet: true });
      expect(resolutionImports()).toEqual([
        {
          file_path: "resolution-consumer.ts",
          source: "./lib",
          resolved_path: "lib.ts",
        },
        {
          file_path: "resolution-consumer.ts",
          source: "#late",
          resolved_path: "late.ts",
        },
      ]);
      expect(refreshedResolution).toEqual(resolutionImports());
      expect(withCycle).toEqual(snapshot());

      mkdirSync(join(root, "late"));
      renameSync(join(root, "late.ts"), join(root, "late/index.ts"));
      git("add", "-A");
      git("commit", "-qm", "rename late module");
      await update("late.ts", "late/index.ts");
      const afterRename = snapshot();
      expect(afterRename.dependencies).toContainEqual({
        from_path: "late-consumer.ts",
        to_path: "late/index.ts",
        kind: "static",
      });
      await runCodemapIndex(db, { mode: "full", quiet: true });
      expect(afterRename).toEqual(snapshot());
      unlinkSync(join(root, "other.ts"));
      unlinkSync(join(root, "late/index.ts"));
      git("add", "-A");
      git("commit", "-qm", "delete modules");
      await update("other.ts", "late/index.ts");
      const incremental = snapshot();
      await runCodemapIndex(db, { mode: "full", quiet: true });
      expect(incremental).toEqual(snapshot());
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
