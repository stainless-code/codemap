import { afterEach, describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import nodenextGolden from "../fixtures/golden/resolution/nodenext.json";
import symlinkGolden from "../fixtures/golden/resolution/symlink-root.json";
import { createCodemap } from "./api";
import { createModuleResolver, resolveModuleSpecifier } from "./resolver";
import {
  resetRuntimeForTest,
  installCodemapTestTeardown,
} from "./test-helpers/runtime-reset";
import { canCreateSymlinks } from "./test/symlink-capable";

installCodemapTestTeardown();
const temporaryDirs: string[] = [];
afterEach(() => {
  for (const dir of temporaryDirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
function temporaryDirectory(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "codemap-resolution-")));
  temporaryDirs.push(dir);
  return dir;
}
async function indexGraph(root: string) {
  resetRuntimeForTest();
  const cm = await createCodemap({ root });
  await cm.index({ mode: "full", quiet: true });
  return {
    imports: cm.query(
      "SELECT file_path, source, resolved_path FROM imports ORDER BY file_path, line_number",
    ),
    dependencies: cm.query(
      "SELECT from_path, to_path FROM dependencies ORDER BY from_path, to_path",
    ),
  };
}

test.skipIf(!canCreateSymlinks())(
  "symlinked and real roots match the import graph golden and reject escapes",
  async () => {
    const base = temporaryDirectory();
    const root = join(base, "project");
    mkdirSync(root);
    writeFileSync(join(root, "package.json"), "{}");
    writeFileSync(join(root, "index.ts"), "export const value = 1;\n");
    writeFileSync(
      join(root, "consumer.ts"),
      'import { value } from "./index";\nimport { secret } from "./escape";\nexport const result = value + secret;\n',
    );
    writeFileSync(join(base, "outside.ts"), "export const secret = 2;\n");
    symlinkSync(join(base, "outside.ts"), join(root, "escape.ts"));
    const linkedRoot = join(base, "linked-project");
    symlinkSync(root, linkedRoot, "dir");
    expect(await indexGraph(root)).toEqual(symlinkGolden);
    expect(await indexGraph(linkedRoot)).toEqual(symlinkGolden);
    const cm = await createCodemap({ root });
    expect(cm.root).toBe(realpathSync(root));
  },
);

test("NodeNext runtime extensions and package self-reference match the import graph golden", async () => {
  const root = temporaryDirectory();
  cpSync(
    join(import.meta.dir, "../fixtures/golden/resolution/nodenext"),
    root,
    { recursive: true },
  );
  mkdirSync(join(root, "dist"));
  writeFileSync(join(root, "dist/generated.js"), "export const built = 1;\n");
  expect(await indexGraph(root)).toEqual(nodenextGolden);
  for (const row of nodenextGolden.imports) {
    expect(resolveModuleSpecifier(join(root, "consumer.ts"), row.source)).toBe(
      row.resolved_path,
    );
  }
});

test("JS importers keep the named .js file when a same-named .ts sibling exists", async () => {
  const root = temporaryDirectory();
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  writeFileSync(join(root, "worker.js"), "export const runtime = 1;\n");
  writeFileSync(join(root, "worker.ts"), "export const source = 1;\n");
  writeFileSync(join(root, "consumer.js"), 'import "./worker.js";\n');
  writeFileSync(join(root, "consumer.ts"), 'import "./worker.js";\n');
  const graph = await indexGraph(root);
  expect(graph.dependencies).toEqual([
    { from_path: "consumer.js", to_path: "worker.js" },
    { from_path: "consumer.ts", to_path: "worker.ts" },
  ]);
});

test("refreshing module resolution re-reads tsconfig and package manifests", () => {
  const root = temporaryDirectory();
  writeFileSync(join(root, "source.ts"), "export const use = 1;\n");
  writeFileSync(
    join(root, "tsconfig.base.json"),
    JSON.stringify({ compilerOptions: { paths: { "@local/*": ["./old/*"] } } }),
  );
  writeFileSync(
    join(root, "tsconfig.json"),
    JSON.stringify({ extends: "./tsconfig.base.json" }),
  );
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "fixture", imports: { "#target": "./a.ts" } }),
  );
  for (const file of ["old/target.ts", "new/target.ts", "a.ts", "b.ts"]) {
    mkdirSync(join(root, file, ".."), { recursive: true });
    writeFileSync(join(root, file), "export const target = 1;\n");
  }

  const resolver = createModuleResolver(root, join(root, "tsconfig.json"));
  const source = join(root, "source.ts");
  expect(resolver.resolveModuleSpecifier(source, "@local/target")).toBe(
    "old/target.ts",
  );
  expect(resolver.resolveModuleSpecifier(source, "#target")).toBe("a.ts");

  writeFileSync(
    join(root, "tsconfig.base.json"),
    JSON.stringify({ compilerOptions: { paths: { "@local/*": ["./new/*"] } } }),
  );
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "fixture", imports: { "#target": "./b.ts" } }),
  );
  resolver.refreshModuleResolution();

  expect(resolver.resolveModuleSpecifier(source, "@local/target")).toBe(
    "new/target.ts",
  );
  expect(resolver.resolveModuleSpecifier(source, "#target")).toBe("b.ts");
});

describe("an own package that changes while the process runs", () => {
  const source = "packages/foo/src/index.ts";
  const copied = "node_modules/@local/foo/dist/index.js";

  function writePackages() {
    const root = temporaryDirectory();
    const write = (path: string, content: unknown = "") => {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(
        join(root, path),
        typeof content === "string" ? content : JSON.stringify(content),
      );
    };
    const manifest = {
      name: "@local/foo",
      version: "1.0.0",
      main: "./dist/index.js",
    };
    write("package.json", { private: true, workspaces: ["packages/*"] });
    write("packages/foo/package.json", manifest);
    write("packages/app/package.json", {
      name: "app",
      dependencies: { "@local/foo": "^1.0.0" },
    });
    const place = join(root, "node_modules/@local/foo");
    const uninstall = () => rmSync(place, { recursive: true, force: true });
    const resolver = createModuleResolver(root, null);
    return {
      write,
      remove: (path: string) => rmSync(join(root, path)),
      link() {
        uninstall();
        mkdirSync(join(place, ".."), { recursive: true });
        symlinkSync(join(root, "packages/foo"), place, "junction");
      },
      copy() {
        uninstall();
        write("node_modules/@local/foo/package.json", manifest);
        write(copied);
      },
      resolver,
      resolved: (from = "packages/app/a.ts") =>
        resolver.resolveModuleSpecifier(join(root, from), "@local/foo"),
    };
  }

  test("finds a source that comes and goes", () => {
    const { write, remove, resolved } = writePackages();
    expect(resolved()).toBeNull();
    write(source);
    expect(resolved()).toBe(source);
    remove(source);
    expect(resolved()).toBeNull();
    write(source);
    expect(resolved()).toBe(source);
  });

  test.skipIf(!canCreateSymlinks())(
    "follows an install that links or copies it",
    () => {
      const { write, link, copy, resolved } = writePackages();
      write(source);
      link();
      expect(resolved()).toBe(source);
      copy();
      expect(resolved("packages/app/other/b.ts")).toBe(copied);
      expect(resolved()).toBe(copied);
      link();
      expect(resolved()).toBe(source);
    },
  );

  test("keeps its answers only as long as an index run", () => {
    const { write, resolver, resolved } = writePackages();
    const forget = resolver.keepAnswers();
    expect(resolved()).toBeNull();
    write(source);
    expect(resolved()).toBeNull();
    resolver.refreshModuleResolution();
    expect(resolved()).toBe(source);
    forget();
    expect(resolved()).toBe(source);
  });
});

test("does not follow the project references of a configured tsconfig", () => {
  const root = temporaryDirectory();
  writeFileSync(
    join(root, "tsconfig.json"),
    JSON.stringify({
      references: [{ path: "./tsconfig.app.json" }],
      files: [],
    }),
  );
  writeFileSync(
    join(root, "tsconfig.app.json"),
    JSON.stringify({ compilerOptions: { paths: { "@ref/*": ["./lib/*"] } } }),
  );
  mkdirSync(join(root, "lib"), { recursive: true });
  mkdirSync(join(root, "app/src"), { recursive: true });
  writeFileSync(join(root, "lib/x.ts"), "export const x = 1;\n");
  writeFileSync(
    join(root, "app/src/a.ts"),
    'import { x } from "@ref/x";\nexport const use = x;\n',
  );

  // `resolverOptions` sets no `tsconfig.references`, so oxc-resolver reads only
  // the configured file and its `extends` chain. Pinned so a default change in
  // oxc-resolver cannot silently break the documented promise in
  // `apps/docs/content/guides/config.mdx` or the fingerprint, which hashes that
  // chain and nothing else.
  expect(
    createModuleResolver(
      root,
      join(root, "tsconfig.json"),
    ).resolveModuleSpecifier(join(root, "app/src/a.ts"), "@ref/x"),
  ).toBeNull();
  // The referenced project's config does supply the alias, so `null` above is
  // about the reference not being followed, not about a broken fixture.
  expect(
    createModuleResolver(
      root,
      join(root, "tsconfig.app.json"),
    ).resolveModuleSpecifier(join(root, "app/src/a.ts"), "@ref/x"),
  ).toBe("lib/x.ts");
});

test("legacy package entry points use main for require and module for import", async () => {
  const root = temporaryDirectory();
  mkdirSync(join(root, "pkg"));
  writeFileSync(
    join(root, "pkg/package.json"),
    '{"module":"./esm.js","main":"./cjs.js"}',
  );
  writeFileSync(join(root, "pkg/esm.js"), "export const value = 1;\n");
  writeFileSync(join(root, "pkg/cjs.js"), "module.exports = 2;\n");
  writeFileSync(
    join(root, "consumer.ts"),
    'import "./pkg";\nconst legacy = require("./pkg");\n',
  );
  expect((await indexGraph(root)).imports).toEqual([
    { file_path: "consumer.ts", source: "./pkg", resolved_path: "pkg/esm.js" },
    { file_path: "consumer.ts", source: "./pkg", resolved_path: "pkg/cjs.js" },
  ]);
});
