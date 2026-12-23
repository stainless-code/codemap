import { describe, expect, it } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveCodemapConfig } from "../config";
import type { CodemapUserConfig } from "../config";
import { getMeta, setMeta } from "../db";
import type { CodemapDatabase } from "../db";
import { parseWorkerInput } from "../parse-worker-core";
import { configureResolver } from "../resolver";
import { initCodemap } from "../runtime";
import { openCodemapDatabase } from "../sqlite-db";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { runCodemapIndex } from "./run-index";

installCodemapTestTeardown();

/** ~57 normalised tokens — comfortably above the default 40-token floor. */
const SHARED_BLOCK = `  const rows = orders
    .filter((order) => order.status !== "cancelled")
    .map((order) => ({
      id: order.id,
      total: order.lines.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0),
    }))
    .filter((row) => row.total > 0);`;

const FILE_A = `export function summariseA(orders) {\n${SHARED_BLOCK}\n  return rows.length;\n}\n`;

// Same block, wrapped in a larger function so the clone sits inside a longer span.
const FILE_B = `export function summariseB(orders, audit) {\n  audit.push({ step: "start" });\n  if (audit.length > 10) audit.shift();\n${SHARED_BLOCK}\n  audit.push({ step: "done" });\n  return rows.length;\n}\n`;

function templateFile(name: string): string {
  return [
    `export function ${name}(rows) {`,
    "  const names = rows",
    "    .filter((row) => row.total > 0)",
    "    .map((row) => row.name)",
    '    .join(", ");',
    "  const summary = rows",
    "    .filter((row) => row.active)",
    "    .map((row) => row.label)",
    '    .join(" | ");',
    "  return `alpha",
    "beta",
    "gamma-end`;",
    "}",
    "",
  ].join("\n");
}

/** Two short identical snippets — each well under the token floor. */
const SHORT_CLONES = `export function shortA(value) {\n  const normalised = value.trim().toLowerCase();\n  return normalised;\n}\n\nexport function shortB(value) {\n  const normalised = value.trim().toLowerCase();\n  return normalised;\n}\n`;

function makeRoot(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "clones-index-")));
  for (const [path, source] of Object.entries(files)) {
    writeFileSync(join(root, path), source);
  }
  writeFileSync(join(root, "package.json"), '{ "name": "clones-fixture" }\n');
  return root;
}

async function indexRoot(
  root: string,
  userConfig: CodemapUserConfig,
): Promise<{ db: CodemapDatabase; close: () => void }> {
  const db = openCodemapDatabase(":memory:");
  initCodemap(resolveCodemapConfig(root, userConfig));
  configureResolver(root, null);
  await runCodemapIndex(db, { mode: "full", quiet: true });
  return { db, close: () => closeQuietly(db) };
}

function closeQuietly(db: CodemapDatabase): void {
  try {
    db.close();
  } catch {
    // Already closed by the runtime teardown.
  }
}

function cloneRecipeRows(db: CodemapDatabase) {
  const sql = readFileSync(
    new URL("../../templates/recipes/clones.sql", import.meta.url),
    "utf8",
  );
  return db
    .query<{
      group_id: number;
      mode: string;
      token_length: number;
      instance_count: number;
      file_path: string;
      line_start: number;
      line_end: number;
    }>(sql)
    .all(40, 2, "", 0, 50);
}

function countRows(db: CodemapDatabase, table: string): number {
  return db.query<{ c: number }>(`SELECT COUNT(*) AS c FROM ${table}`).get()!.c;
}

function cloneSnapshot(db: CodemapDatabase) {
  return {
    groups: db
      .query(
        "SELECT id, mode, token_length, instance_count FROM clone_groups ORDER BY id",
      )
      .all(),
    instances: db
      .query(
        "SELECT id, group_id, file_path, line_start, line_end, token_start, token_length FROM clone_instances ORDER BY id",
      )
      .all(),
  };
}

describe("clone detection is opt-in", () => {
  it("tokenises nothing and fills no clone table while disabled", async () => {
    const root = makeRoot({ "a.ts": FILE_A, "b.ts": FILE_B });
    try {
      // The worker only emits a stream when asked, so a default run has no
      // tokenisation to pay for at all.
      const off = parseWorkerInput({ files: ["a.ts"], projectRoot: root });
      expect(off.results[0]?.cloneTokens).toBeUndefined();
      const on = parseWorkerInput({
        files: ["a.ts"],
        projectRoot: root,
        clonesEnabled: true,
      });
      expect(on.results[0]?.cloneTokens?.tokens.length).toBeGreaterThan(40);

      const { db } = await indexRoot(root, { include: ["**/*.ts"] });
      expect(countRows(db, "clone_groups")).toBe(0);
      expect(countRows(db, "clone_instances")).toBe(0);
      expect(countRows(db, "clone_token_streams")).toBe(0);
      expect(cloneRecipeRows(db)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("groups planted clones across files, including inside a larger function", async () => {
    const root = makeRoot({ "a.ts": FILE_A, "b.ts": FILE_B });
    try {
      const { db } = await indexRoot(root, {
        include: ["**/*.ts"],
        clones: { enabled: true },
      });
      const rows = cloneRecipeRows(db);
      expect(rows.map((row) => row.file_path)).toEqual(["a.ts", "b.ts"]);
      expect(new Set(rows.map((row) => row.group_id)).size).toBe(1);
      expect(rows[0]!.mode).toBe("strict");
      expect(rows[0]!.token_length).toBeGreaterThanOrEqual(40);
      expect(rows[0]!.instance_count).toBe(2);
      // The clone in `b.ts` starts below its first line — it sits inside a
      // larger function, which whole-function hashing would miss.
      expect(rows[1]!.line_start).toBeGreaterThan(2);
      expect(countRows(db, "clone_token_streams")).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ends a span at the last line of a multi-line template token (#413)", async () => {
    const root = makeRoot({
      "a.ts": templateFile("renderA"),
      "b.ts": templateFile("renderB"),
    });
    try {
      const { db } = await indexRoot(root, {
        include: ["**/*.ts"],
        clones: { enabled: true },
      });
      let rows = cloneRecipeRows(db);
      expect(rows.map((row) => row.line_end)).toEqual([12, 12]);

      writeFileSync(
        join(root, "b.ts"),
        `// header\n${templateFile("renderB")}`,
      );
      await runCodemapIndex(db, { mode: "incremental", quiet: true });
      rows = cloneRecipeRows(db);
      expect(rows.map((row) => row.line_end)).toEqual([12, 13]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    [
      "a function",
      "function first() {\n  a();\n  b();\n}",
      "function second() {\n  c();\n}",
    ],
    ["an empty object", "register({\n\n\n});", "register({ name: 1 });"],
  ])(
    "ends a span on the line where %s starts, if the copies differ after that (#413)",
    async (_kind, tailA, tailB) => {
      const root = makeRoot({
        "a.ts": `${FILE_A}${tailA}\n`,
        "b.ts": `${FILE_A.replace("summariseA", "other")}${tailB}\n`,
      });
      try {
        const { db } = await indexRoot(root, {
          include: ["**/*.ts"],
          clones: { enabled: true },
        });
        const tailLine = FILE_A.split("\n").length;
        expect(cloneRecipeRows(db).map((row) => row.line_end)).toEqual([
          tailLine,
          tailLine,
        ]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("never reports spans under the configured token floor", async () => {
    const root = makeRoot({ "short.ts": SHORT_CLONES });
    try {
      const { db } = await indexRoot(root, {
        include: ["**/*.ts"],
        clones: { enabled: true, minTokens: 40 },
      });
      expect(countRows(db, "clone_token_streams")).toBe(1);
      expect(cloneRecipeRows(db)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refreshes clone groups on an incremental run", async () => {
    const root = makeRoot({ "a.ts": FILE_A, "b.ts": FILE_B });
    try {
      const { db } = await indexRoot(root, {
        include: ["**/*.ts"],
        clones: { enabled: true },
      });
      expect(cloneRecipeRows(db)).toHaveLength(2);

      // Drop the copy in `b.ts`: the group must disappear without --full.
      writeFileSync(join(root, "b.ts"), "export const b = 1;\n");
      await runCodemapIndex(db, { mode: "incremental", quiet: true });
      expect(cloneRecipeRows(db)).toEqual([]);
      expect(countRows(db, "clone_groups")).toBe(0);
      expect(countRows(db, "clone_instances")).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("matches a fresh full index after copying, renaming, swapping and deleting files incrementally", async () => {
    const config: CodemapUserConfig = {
      include: ["**/*.ts"],
      clones: { enabled: true },
    };
    const root = makeRoot({
      "a.ts": FILE_A,
      "b.ts": FILE_B,
      "c.ts": "export const c = 1;\n",
    });
    const incremental = await indexRoot(root, config);
    const fullDb = openCodemapDatabase(":memory:");
    try {
      await runCodemapIndex(fullDb, { mode: "full", quiet: true });
      const sync = async (label: string) => {
        const incrementalResult = await runCodemapIndex(incremental.db, {
          mode: "incremental",
          quiet: true,
        });
        expect(incrementalResult.mode, label).toBe("incremental");
        const fullResult = await runCodemapIndex(fullDb, {
          mode: "full",
          quiet: true,
        });
        expect(fullResult.mode, label).toBe("full");
        expect(cloneSnapshot(incremental.db), label).toEqual(
          cloneSnapshot(fullDb),
        );
      };

      writeFileSync(join(root, "d.ts"), FILE_A);
      await sync("copy");
      expect(
        cloneRecipeRows(incremental.db).map((row) => row.file_path),
      ).toContain("d.ts");

      renameSync(join(root, "b.ts"), join(root, "e.ts"));
      await sync("rename");
      expect(cloneRecipeRows(incremental.db).map((r) => r.file_path)).toContain(
        "e.ts",
      );

      const a = readFileSync(join(root, "a.ts"));
      const c = readFileSync(join(root, "c.ts"));
      writeFileSync(join(root, "a.ts"), c);
      writeFileSync(join(root, "c.ts"), a);
      await sync("swap");
      expect(
        cloneRecipeRows(incremental.db).map((row) => row.file_path),
      ).toContain("c.ts");

      rmSync(join(root, "c.ts"));
      await sync("delete");
    } finally {
      incremental.close();
      closeQuietly(fullDb);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("forces a full rebuild when the clones meta key is missing but clones are enabled (item 1)", async () => {
    const root = makeRoot({ "a.ts": FILE_A, "b.ts": FILE_B });
    let db: CodemapDatabase | undefined;
    try {
      db = openCodemapDatabase(":memory:");
      // Index with clones off, then delete the meta row a pre-feature index
      // would not have (the row this branch added).
      initCodemap(resolveCodemapConfig(root, { include: ["**/*.ts"] }));
      configureResolver(root, null);
      await runCodemapIndex(db, { mode: "full", quiet: true });
      db.run("DELETE FROM meta WHERE key = 'clones_enabled'");

      // Now enable clones: incremental must upgrade to full so every file is
      // tokenised, not just changed ones.
      initCodemap(
        resolveCodemapConfig(root, {
          include: ["**/*.ts"],
          clones: { enabled: true },
        }),
      );
      configureResolver(root, null);
      const result = await runCodemapIndex(db, {
        mode: "incremental",
        quiet: true,
      });
      expect(result.mode).toBe("full");
      expect(cloneRecipeRows(db)).toHaveLength(2);
    } finally {
      if (db) closeQuietly(db);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("recomputes clone groups when minTokens changes on an unchanged tree (item 2)", async () => {
    const root = makeRoot({ "a.ts": FILE_A, "b.ts": FILE_B });
    let db: CodemapDatabase | undefined;
    try {
      db = openCodemapDatabase(":memory:");
      initCodemap(
        resolveCodemapConfig(root, {
          include: ["**/*.ts"],
          clones: { enabled: true },
        }),
      );
      configureResolver(root, null);
      await runCodemapIndex(db, { mode: "full", quiet: true });
      expect(cloneRecipeRows(db)).toHaveLength(2);

      // Raise the floor above every stored group without touching the tree:
      // the derived pass must rerun (full rebuild) instead of keeping stale
      // groups on the idle branch.
      initCodemap(
        resolveCodemapConfig(root, {
          include: ["**/*.ts"],
          clones: { enabled: true, minTokens: 100_000 },
        }),
      );
      configureResolver(root, null);
      const result = await runCodemapIndex(db, {
        mode: "incremental",
        quiet: true,
      });
      expect(result.mode).toBe("full");
      expect(cloneRecipeRows(db)).toEqual([]);
      expect(countRows(db, "clone_groups")).toBe(0);
    } finally {
      if (db) closeQuietly(db);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("stays scoped (no full promotion) for a files run with clones enabled", async () => {
    // Gards the settings check: a fresh scoped run has no clones_settings
    // record, but scoped runs declare partial coverage by construction and
    // must not be promoted to a full rebuild.
    const root = makeRoot({ "a.ts": FILE_A, "b.ts": FILE_B });
    let db: CodemapDatabase | undefined;
    try {
      db = openCodemapDatabase(":memory:");
      initCodemap(
        resolveCodemapConfig(root, {
          include: ["**/*.ts"],
          clones: { enabled: true },
        }),
      );
      configureResolver(root, null);
      const result = await runCodemapIndex(db, {
        mode: "files",
        files: ["a.ts"],
        quiet: true,
      });
      expect(result.mode).toBe("files");
    } finally {
      if (db) closeQuietly(db);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("recomputes clone groups after a minTokens change even when scoped/idle runs intervened (round 2 item 1)", async () => {
    const root = makeRoot({ "a.ts": FILE_A, "b.ts": FILE_B });
    let db: CodemapDatabase | undefined;
    try {
      db = openCodemapDatabase(":memory:");
      initCodemap(
        resolveCodemapConfig(root, {
          include: ["**/*.ts"],
          clones: { enabled: true },
        }),
      );
      configureResolver(root, null);
      await runCodemapIndex(db, { mode: "full", quiet: true });
      expect(cloneRecipeRows(db)).toHaveLength(2);

      // Raise the floor above every stored group. A scoped `files` run and
      // an idle `files: []` run follow — neither recomputes clones over the
      // whole tree, so neither may certify the new settings.
      initCodemap(
        resolveCodemapConfig(root, {
          include: ["**/*.ts"],
          clones: { enabled: true, minTokens: 100_000 },
        }),
      );
      configureResolver(root, null);
      const scoped = await runCodemapIndex(db, {
        mode: "files",
        files: ["a.ts"],
        quiet: true,
      });
      expect(scoped.mode).toBe("files");
      const idle = await runCodemapIndex(db, {
        mode: "files",
        files: [],
        quiet: true,
      });
      expect(idle.mode).toBe("files");

      // An incremental run on the unchanged tree must still see the
      // settings change and recompute groups with the new floor, instead of
      // keeping the stale groups the scoped/idle runs left behind.
      const result = await runCodemapIndex(db, {
        mode: "incremental",
        quiet: true,
      });
      expect(result.mode).toBe("full");
      expect(cloneRecipeRows(db)).toEqual([]);
      expect(countRows(db, "clone_groups")).toBe(0);
    } finally {
      if (db) closeQuietly(db);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("restores clone groups after a setting is changed for a scoped run and changed back", async () => {
    const root = makeRoot({ "a.ts": FILE_A, "b.ts": FILE_B });
    let db: CodemapDatabase | undefined;
    const configure = (minTokens?: number) => {
      initCodemap(
        resolveCodemapConfig(root, {
          include: ["**/*.ts"],
          clones: {
            enabled: true,
            ...(minTokens === undefined ? {} : { minTokens }),
          },
        }),
      );
      configureResolver(root, null);
    };
    try {
      db = openCodemapDatabase(":memory:");
      configure();
      await runCodemapIndex(db, { mode: "full", quiet: true });
      expect(cloneRecipeRows(db)).toHaveLength(2);

      configure(100_000);
      await runCodemapIndex(db, {
        mode: "files",
        files: ["a.ts"],
        quiet: true,
      });

      configure();
      await runCodemapIndex(db, { mode: "incremental", quiet: true });
      expect(cloneRecipeRows(db)).toHaveLength(2);
    } finally {
      if (db) closeQuietly(db);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("records a token version so a pre-#420 settings record forces a rebuild (#420)", async () => {
    const root = makeRoot({ "a.ts": FILE_A, "b.ts": FILE_B });
    let db: CodemapDatabase | undefined;
    try {
      db = openCodemapDatabase(":memory:");
      initCodemap(
        resolveCodemapConfig(root, {
          include: ["**/*.ts"],
          clones: { enabled: true },
        }),
      );
      configureResolver(root, null);
      await runCodemapIndex(db, { mode: "full", quiet: true });
      const settings = JSON.parse(
        getMeta(db, "clones_settings") ?? "null",
      ) as unknown[];
      expect(settings).toHaveLength(4);
      expect(settings[0]).toBe(true);
      expect(settings[1]).toBe(40);
      expect(settings[2]).toBe("strict");

      // Simulate an index built with the old tokens: its stored record has no
      // version, so the settings check must promote this incremental run.
      setMeta(db, "clones_settings", JSON.stringify([true, 40, "strict"]));
      const result = await runCodemapIndex(db, {
        mode: "incremental",
        quiet: true,
      });
      expect(result.mode).toBe("full");
    } finally {
      if (db) closeQuietly(db);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
