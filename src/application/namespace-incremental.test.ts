/**
 * #276 incremental equality: a scoped run must land on the same resolution
 * state as a fresh full index for TypeScript namespace members and qualified
 * heritage bases.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

import { resolveCodemapConfig } from "../config";
import { closeDb, openDb } from "../db";
import { hashContent } from "../hash";
import { configureResolver } from "../resolver";
import { initCodemap } from "../runtime";
import { executeQuery } from "./query-engine";
import type { QueryBindValue } from "./query-engine";
import { runCodemapIndex } from "./run-index";
import type { RunIndexOptions } from "./run-index";

let projectRoot: string;

function write(relPath: string, content: string): void {
  const absPath = join(projectRoot, relPath);
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, content);
}

async function indexProject(options: RunIndexOptions = { mode: "full" }) {
  const db = openDb();
  try {
    return await runCodemapIndex(db, { ...options, quiet: true });
  } finally {
    closeDb(db);
  }
}

function query<T>(sql: string, bindValues?: QueryBindValue[]): T[] {
  const payload = executeQuery({ sql, root: projectRoot, bindValues });
  if (!Array.isArray(payload)) {
    throw new Error(`query failed: ${JSON.stringify(payload)}`);
  }
  return payload as T[];
}

const NS_SOURCE = `export namespace Outer {
  export function helper() {}
}

export namespace API {
  export class Base {}
}

class Base {}

export class LocalChild extends API.Base {}
`;

const NS_SOURCE_UNEXPORTED = `export namespace Outer {
  export function helper() {}
}

namespace API {
  export class Base {}
}

class Base {}

export class LocalChild extends API.Base {}
`;

const CONSUMER_SOURCE = `import { Outer, API } from "./ns";

Outer.helper();

class Base {}

export class Child extends API.Base {}
`;

const BARREL_NS = `export namespace API {
  export class Base {}
}
`;

const BARREL_NS_MEMBER_GONE = `export namespace API {
  export class Core {}
}
`;

const BARREL_NS_UNEXPORTED = `namespace API {
  export class Base {}
}
`;

const BARREL_CHILD_SOURCE = `import { API } from "./barrel-far";

export class Child extends API.Base {}
`;

const RETARGETED_NS = `export namespace API {
  export class Base {}
}
`;

/**
 * External: one namespace declared twice at module scope, exported only by the second
 * declaration. TypeScript rejects this mix with TS2395 ("Individual
 * declarations in merged declaration 'API' must be all exported or all local")
 * but still merges the two symbol tables, so Codemap recovers it as one group:
 * the members of both declarations stay reachable through the namespace the
 * file exports. Compare `NESTED_MERGED_NS_SOURCE` below, which is valid
 * TypeScript because every declaration carries `export`.
 */
const MERGED_NS_SOURCE = `namespace API {
  export class A {}
}

export namespace API {
  export class B {}
}
`;

const MERGED_CHILD_SOURCE = `import { API } from "./ns";

export class ChildA extends API.A {}

export class ChildB extends API.B {}
`;

const NESTED_MERGED_NS_SOURCE = `export namespace Outer {
  export namespace API {
    export class A {}
  }

  export namespace API {
    export class B {}

    export function makeA(): A {
      return new A();
    }
  }
}

export namespace Second {
  export namespace Inner {
    export class C {}
  }

  export namespace Inner {
    export class D {}
  }
}
`;

const NESTED_MERGED_CHILD_SOURCE = `import { Outer, Second } from "./ns";

export class ChildA extends Outer.API.A {}

export class ChildB extends Outer.API.B {}

export class ChildC extends Second.Inner.C {}

export class ChildD extends Second.Inner.D {}
`;

const NESTED_HIDDEN_NS_SOURCE = `export namespace Outer {
  namespace Hidden {
    export class X {}
  }

  namespace Hidden {
    export class Y {}
  }
}
`;

const NESTED_HIDDEN_CHILD_SOURCE = `import { Outer } from "./ns";

export class ChildX extends Outer.Hidden.X {}

export class ChildY extends Outer.Hidden.Y {}
`;

const HOMONYM_NS_SOURCE = `import { X } from "./x";

export namespace API {
  export class Base {}
}

class Base {}

export class LocalChild extends API.Base {}
`;

function snapshotResolution() {
  return {
    calls: query(
      `SELECT c.file_path, c.callee_name,
              c.callee_resolution_kind AS resolution_kind,
              s.file_path AS target_file, s.name AS target_name,
              s.kind AS target_kind, s.line_start AS target_line_start
       FROM calls c
       LEFT JOIN symbols s ON s.id = c.callee_symbol_id
       WHERE c.file_path IN ('consumer.ts', 'ns.ts')
       ORDER BY c.file_path, c.callee_name, c.line_start, c.column_start`,
    ),
    bindings: query(
      `SELECT r.file_path, r.name, r.kind AS reference_kind,
              b.resolution_kind, b.is_external,
              s.file_path AS target_file, s.name AS target_name,
              s.kind AS target_kind, s.line_start AS target_line_start,
              s.scope_local_id AS target_scope_local_id
       FROM bindings b
       JOIN "references" r ON r.id = b.reference_id
       LEFT JOIN symbols s ON s.id = b.resolved_symbol_id
       WHERE r.file_path IN ('consumer.ts', 'ns.ts')
       ORDER BY r.file_path, r.line_start, r.column_start, r.name, r.kind`,
    ),
    type_heritage: query(
      `SELECT h.child_file_path, h.child_name, h.relation,
              h.base_simple_name, h.base_qualified_name,
              h.base_file_path, h.resolution_kind,
              s.file_path AS target_file, s.name AS target_name,
              s.kind AS target_kind, s.line_start AS target_line_start
       FROM type_heritage h
       LEFT JOIN symbols s ON s.id = h.base_symbol_id
       WHERE h.child_file_path IN ('consumer.ts', 'ns.ts')
       ORDER BY h.child_file_path, h.child_name, h.relation,
                h.base_simple_name`,
    ),
  };
}

function git(...args: string[]): void {
  execFileSync("git", args, { cwd: projectRoot, stdio: "ignore" });
}

function commitAll(message: string): void {
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    message,
  );
}

function commitFixture(): void {
  git("init", "-q");
  commitAll("fixture");
}

async function indexFresh() {
  rmSync(join(projectRoot, ".codemap"), { recursive: true, force: true });
  await indexProject();
}

beforeEach(() => {
  projectRoot = realpathSync(mkdtempSync(join(tmpdir(), "ns-incremental-")));
  writeFileSync(join(projectRoot, "package.json"), "{}");
  writeFileSync(join(projectRoot, ".gitignore"), ".codemap/\n");
  initCodemap(resolveCodemapConfig(projectRoot, {}));
  configureResolver(projectRoot, null);
  write("ns.ts", NS_SOURCE);
  write("consumer.ts", CONSUMER_SOURCE);
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
});

describe("#276 scoped runs match a fresh full index", () => {
  const scenarios = [
    {
      label: "editing only the importer (incremental)",
      target: "consumer.ts",
      options: { mode: "incremental" } satisfies RunIndexOptions,
    },
    {
      label: "editing only the importer (--files)",
      target: "consumer.ts",
      options: {
        mode: "files",
        files: ["consumer.ts"],
      } satisfies RunIndexOptions,
    },
    {
      label: "editing only the namespace file (incremental)",
      target: "ns.ts",
      options: { mode: "incremental" } satisfies RunIndexOptions,
    },
    {
      label: "editing only the namespace file (--files)",
      target: "ns.ts",
      options: { mode: "files", files: ["ns.ts"] } satisfies RunIndexOptions,
    },
  ] as const;

  it.each(scenarios)("$label", async ({ target, options }) => {
    if (options.mode === "incremental") commitFixture();
    await indexProject();
    expect(snapshotResolution().calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          callee_name: "Outer.helper",
          target_file: "ns.ts",
          target_name: "helper",
        }),
      ]),
    );

    const touched = `${target === "ns.ts" ? NS_SOURCE : CONSUMER_SOURCE}// touch\n`;
    write(target, touched);
    const scopedPass = await indexProject(options);
    expect(scopedPass.indexed).toBeGreaterThan(0);
    expect(
      query<{ content_hash: string }>(
        "SELECT content_hash FROM files WHERE path = ?",
        [target],
      ),
    ).toEqual([{ content_hash: hashContent(touched) }]);
    const scoped = snapshotResolution();

    await indexFresh();
    expect(scoped).toEqual(snapshotResolution());
  });

  it.each([
    { label: "an uncommitted worktree edit", commit: false },
    { label: "a committed edit", commit: true },
  ])("processes $label in incremental mode", async ({ commit }) => {
    commitFixture();
    await indexProject();

    const touched = `${NS_SOURCE}// touch\n`;
    write("ns.ts", touched);
    if (commit) commitAll("touch ns");
    const scopedPass = await indexProject({ mode: "incremental" });
    expect(scopedPass.indexed).toBeGreaterThan(0);
    expect(
      query<{ content_hash: string }>(
        "SELECT content_hash FROM files WHERE path = ?",
        ["ns.ts"],
      ),
    ).toEqual([{ content_hash: hashContent(touched) }]);

    const scoped = snapshotResolution();
    await indexFresh();
    expect(scoped).toEqual(snapshotResolution());
  });

  it.each([
    {
      label: "incremental",
      options: { mode: "incremental" } satisfies RunIndexOptions,
    },
    {
      label: "--files",
      options: { mode: "files", files: ["ns.ts"] } satisfies RunIndexOptions,
    },
  ])(
    "dropping the provider's export clears the stale target but keeps the provider file ($label)",
    async ({ options }) => {
      if (options.mode === "incremental") commitFixture();
      await indexProject();
      expect(snapshotResolution().type_heritage).toContainEqual(
        expect.objectContaining({
          child_name: "Child",
          base_qualified_name: "API.Base",
          target_file: "ns.ts",
          target_name: "Base",
        }),
      );

      write("ns.ts", NS_SOURCE_UNEXPORTED);
      await indexProject(options);
      const scoped = snapshotResolution();
      expect(scoped.type_heritage).toContainEqual(
        expect.objectContaining({
          child_file_path: "consumer.ts",
          child_name: "Child",
          base_qualified_name: "API.Base",
          base_file_path: "ns.ts",
          resolution_kind: "qualified-unresolved",
          target_file: null,
          target_name: null,
        }),
      );

      await indexFresh();
      expect(scoped).toEqual(snapshotResolution());
    },
  );

  it.each([
    {
      label: "incremental",
      options: { mode: "incremental" } satisfies RunIndexOptions,
    },
    {
      label: "--files",
      options: { mode: "files", files: ["ns.ts"] } satisfies RunIndexOptions,
    },
  ])(
    "restoring the provider's export re-resolves a cleared qualified target ($label)",
    async ({ options }) => {
      const providerEdit = async (source: string, message: string) => {
        write("ns.ts", source);
        if (options.mode === "incremental") commitAll(message);
        await indexProject(options);
      };

      if (options.mode === "incremental") commitFixture();
      await indexProject();

      await providerEdit(NS_SOURCE_UNEXPORTED, "drop the export");
      expect(snapshotResolution().type_heritage).toContainEqual(
        expect.objectContaining({
          child_file_path: "consumer.ts",
          child_name: "Child",
          base_qualified_name: "API.Base",
          resolution_kind: "qualified-unresolved",
          target_file: null,
          target_name: null,
        }),
      );

      await providerEdit(NS_SOURCE, "restore the export");
      const scoped = snapshotResolution();
      expect(scoped.type_heritage).toContainEqual(
        expect.objectContaining({
          child_file_path: "consumer.ts",
          child_name: "Child",
          base_qualified_name: "API.Base",
          target_file: "ns.ts",
          target_name: "Base",
        }),
      );

      await indexFresh();
      expect(scoped).toEqual(snapshotResolution());
    },
  );

  it.each([
    { label: "incremental", mode: "incremental" },
    { label: "--files", mode: "files" },
  ] as const)(
    "a provider-only pass re-selects a consumer reached through two barrels ($label)",
    async ({ mode }) => {
      const run = async (paths: readonly string[]) => {
        if (mode === "incremental") {
          commitAll(paths.join(", "));
          await indexProject({ mode: "incremental" });
          return;
        }
        await indexProject({ mode: "files", files: [...paths] });
      };

      write("ns.ts", BARREL_NS);
      write("barrel-near.ts", `export { API } from "./ns";\n`);
      write("barrel-far.ts", `export { API } from "./barrel-near";\n`);
      write("consumer.ts", BARREL_CHILD_SOURCE);
      commitFixture();
      await indexProject();
      expect(snapshotResolution().type_heritage).toContainEqual(
        expect.objectContaining({
          child_name: "Child",
          base_qualified_name: "API.Base",
          target_file: "ns.ts",
          target_name: "Base",
          target_line_start: 2,
        }),
      );

      write("ns.ts", BARREL_NS_MEMBER_GONE);
      await run(["ns.ts"]);
      expect(snapshotResolution().type_heritage).toContainEqual(
        expect.objectContaining({
          child_file_path: "consumer.ts",
          child_name: "Child",
          base_qualified_name: "API.Base",
          base_file_path: "ns.ts",
          resolution_kind: "qualified-unresolved",
          target_file: null,
          target_name: null,
        }),
      );
      write("consumer.ts", `${BARREL_CHILD_SOURCE}// touch\n`);
      await run(["consumer.ts"]);
      expect(snapshotResolution().type_heritage).toContainEqual(
        expect.objectContaining({
          child_file_path: "consumer.ts",
          child_name: "Child",
          base_qualified_name: "API.Base",
          base_file_path: "ns.ts",
          resolution_kind: "qualified-unresolved",
          target_file: null,
        }),
      );

      write("ns.ts", BARREL_NS);
      await run(["ns.ts"]);
      const scoped = snapshotResolution();
      expect(scoped.type_heritage).toContainEqual(
        expect.objectContaining({
          child_file_path: "consumer.ts",
          child_name: "Child",
          target_file: "ns.ts",
          target_name: "Base",
          target_line_start: 2,
        }),
      );

      await indexFresh();
      expect(scoped).toEqual(snapshotResolution());
    },
  );

  it.each([
    { label: "incremental", mode: "incremental" },
    { label: "--files", mode: "files" },
  ] as const)(
    "a barrel chain does not keep a target its terminal provider unexported ($label)",
    async ({ mode }) => {
      const run = async (paths: readonly string[]) => {
        if (mode === "incremental") {
          commitAll(paths.join(", "));
          await indexProject({ mode: "incremental" });
          return;
        }
        await indexProject({ mode: "files", files: [...paths] });
      };

      write("ns.ts", BARREL_NS);
      write("barrel-near.ts", `export { API } from "./ns";\n`);
      write("barrel-far.ts", `export { API } from "./barrel-near";\n`);
      write("consumer.ts", BARREL_CHILD_SOURCE);
      commitFixture();
      await indexProject();
      expect(snapshotResolution().type_heritage).toContainEqual(
        expect.objectContaining({
          child_name: "Child",
          base_qualified_name: "API.Base",
          target_file: "ns.ts",
          target_name: "Base",
        }),
      );

      write("ns.ts", BARREL_NS_UNEXPORTED);
      await run(["ns.ts"]);
      const scoped = snapshotResolution();
      expect(scoped.type_heritage).toContainEqual(
        expect.objectContaining({
          child_file_path: "consumer.ts",
          child_name: "Child",
          base_qualified_name: "API.Base",
          base_file_path: "ns.ts",
          resolution_kind: "qualified-unresolved",
          target_file: null,
          target_name: null,
        }),
      );

      await indexFresh();
      expect(scoped).toEqual(snapshotResolution());
    },
  );

  it.each([
    { label: "incremental", mode: "incremental" },
    { label: "--files", mode: "files" },
  ] as const)(
    "retargeting the innermost barrel re-selects a consumer three barrels away ($label)",
    async ({ mode }) => {
      const run = async (paths: readonly string[]) => {
        if (mode === "incremental") {
          commitAll(paths.join(", "));
          await indexProject({ mode: "incremental" });
          return;
        }
        await indexProject({ mode: "files", files: [...paths] });
      };

      write("ns-a.ts", BARREL_NS);
      write("ns-b.ts", RETARGETED_NS);
      write("barrel-near.ts", `export { API } from "./ns-a";\n`);
      write("barrel-mid.ts", `export { API } from "./barrel-near";\n`);
      write("barrel-far.ts", `export { API } from "./barrel-mid";\n`);
      write("consumer.ts", BARREL_CHILD_SOURCE);
      commitFixture();
      await indexProject();
      expect(snapshotResolution().type_heritage).toContainEqual(
        expect.objectContaining({
          child_name: "Child",
          base_qualified_name: "API.Base",
          target_file: "ns-a.ts",
          target_name: "Base",
        }),
      );

      write("barrel-near.ts", `export { API } from "./ns-b";\n`);
      await run(["barrel-near.ts"]);
      const scoped = snapshotResolution();
      expect(scoped.type_heritage).toContainEqual(
        expect.objectContaining({
          child_file_path: "consumer.ts",
          child_name: "Child",
          base_qualified_name: "API.Base",
          target_file: "ns-b.ts",
          target_name: "Base",
        }),
      );

      await indexFresh();
      expect(scoped).toEqual(snapshotResolution());
    },
  );

  it.each([
    { label: "incremental", mode: "incremental" },
    { label: "--files", mode: "files" },
  ] as const)(
    "a merged namespace keeps both declarations' members ($label)",
    async ({ mode }) => {
      const run = async (paths: readonly string[]) => {
        if (mode === "incremental") {
          commitAll(paths.join(", "));
          await indexProject({ mode: "incremental" });
          return;
        }
        await indexProject({ mode: "files", files: [...paths] });
      };

      write("ns.ts", MERGED_NS_SOURCE);
      write("consumer.ts", MERGED_CHILD_SOURCE);
      commitFixture();
      await indexProject();
      const full = snapshotResolution().type_heritage;
      expect(full).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            child_name: "ChildA",
            base_qualified_name: "API.A",
            target_file: "ns.ts",
            target_name: "A",
            target_line_start: 2,
          }),
          expect.objectContaining({
            child_name: "ChildB",
            base_qualified_name: "API.B",
            target_file: "ns.ts",
            target_name: "B",
            target_line_start: 6,
          }),
        ]),
      );

      write("consumer.ts", `${MERGED_CHILD_SOURCE}// touch\n`);
      await run(["consumer.ts"]);
      const afterConsumer = snapshotResolution();
      await indexFresh();
      expect(afterConsumer).toEqual(snapshotResolution());

      write("ns.ts", `${MERGED_NS_SOURCE}// touch\n`);
      await run(["ns.ts"]);
      const afterProvider = snapshotResolution();
      await indexFresh();
      expect(afterProvider).toEqual(snapshotResolution());
    },
  );

  it.each([
    { label: "incremental", mode: "incremental" },
    { label: "--files", mode: "files" },
  ] as const)(
    "a nested merged namespace keeps both declarations' members ($label)",
    async ({ mode }) => {
      const run = async (paths: readonly string[]) => {
        if (mode === "incremental") {
          commitAll(paths.join(", "));
          await indexProject({ mode: "incremental" });
          return;
        }
        await indexProject({ mode: "files", files: [...paths] });
      };

      write("ns.ts", NESTED_MERGED_NS_SOURCE);
      write("consumer.ts", NESTED_MERGED_CHILD_SOURCE);
      commitFixture();
      await indexProject();
      const full = snapshotResolution();
      expect(full.type_heritage).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            child_name: "ChildA",
            base_qualified_name: "Outer.API.A",
            target_file: "ns.ts",
            target_name: "A",
            target_line_start: 3,
          }),
          expect.objectContaining({
            child_name: "ChildB",
            base_qualified_name: "Outer.API.B",
            target_file: "ns.ts",
            target_name: "B",
            target_line_start: 7,
          }),
          expect.objectContaining({
            child_name: "ChildC",
            base_qualified_name: "Second.Inner.C",
            target_file: "ns.ts",
            target_name: "C",
            target_line_start: 17,
          }),
          expect.objectContaining({
            child_name: "ChildD",
            base_qualified_name: "Second.Inner.D",
            target_file: "ns.ts",
            target_name: "D",
            target_line_start: 21,
          }),
        ]),
      );
      expect(full.bindings).toContainEqual(
        expect.objectContaining({
          file_path: "ns.ts",
          name: "A",
          resolution_kind: "same-file",
          target_file: "ns.ts",
          target_name: "A",
        }),
      );

      write("consumer.ts", `${NESTED_MERGED_CHILD_SOURCE}// touch\n`);
      await run(["consumer.ts"]);
      const afterConsumer = snapshotResolution();
      await indexFresh();
      expect(afterConsumer).toEqual(snapshotResolution());

      write("ns.ts", `${NESTED_MERGED_NS_SOURCE}// touch\n`);
      await run(["ns.ts"]);
      const afterProvider = snapshotResolution();
      await indexFresh();
      expect(afterProvider).toEqual(snapshotResolution());
    },
  );

  it.each([
    { label: "incremental", mode: "incremental" },
    { label: "--files", mode: "files" },
  ] as const)(
    "a nested namespace no declaration exports stays private ($label)",
    async ({ mode }) => {
      const run = async (paths: readonly string[]) => {
        if (mode === "incremental") {
          commitAll(paths.join(", "));
          await indexProject({ mode: "incremental" });
          return;
        }
        await indexProject({ mode: "files", files: [...paths] });
      };

      write("ns.ts", NESTED_HIDDEN_NS_SOURCE);
      write("consumer.ts", NESTED_HIDDEN_CHILD_SOURCE);
      commitFixture();
      await indexProject();
      expect(snapshotResolution().type_heritage).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            child_name: "ChildX",
            base_qualified_name: "Outer.Hidden.X",
            base_file_path: "ns.ts",
            resolution_kind: "qualified-unresolved",
            target_file: null,
            target_name: null,
          }),
          expect.objectContaining({
            child_name: "ChildY",
            base_qualified_name: "Outer.Hidden.Y",
            base_file_path: "ns.ts",
            resolution_kind: "qualified-unresolved",
            target_file: null,
            target_name: null,
          }),
        ]),
      );

      write("ns.ts", `${NESTED_HIDDEN_NS_SOURCE}// touch\n`);
      await run(["ns.ts"]);
      const scoped = snapshotResolution();
      await indexFresh();
      expect(scoped).toEqual(snapshotResolution());
    },
  );

  it.each([
    { label: "incremental", mode: "incremental" },
    { label: "--files", mode: "files" },
  ] as const)(
    "a dependency of the namespace file does not rebind API.Base to the homonym ($label)",
    async ({ mode }) => {
      write("ns.ts", HOMONYM_NS_SOURCE);
      write("x.ts", `export class X {}\n`);
      commitFixture();
      await indexProject();
      expect(snapshotResolution().type_heritage).toContainEqual(
        expect.objectContaining({
          child_file_path: "ns.ts",
          child_name: "LocalChild",
          base_qualified_name: "API.Base",
          target_file: "ns.ts",
          target_name: "Base",
          target_line_start: 4,
        }),
      );

      write("x.ts", `export class X {}\n// touch\n`);
      if (mode === "incremental") {
        commitAll("touch x");
        await indexProject({ mode: "incremental" });
      } else {
        await indexProject({ mode: "files", files: ["x.ts"] });
      }
      const scoped = snapshotResolution();

      await indexFresh();
      expect(scoped).toEqual(snapshotResolution());
    },
  );
});
