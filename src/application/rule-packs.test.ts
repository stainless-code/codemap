import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

import { resolveCodemapConfig } from "../config";
import type { CodemapUserConfig } from "../config";
import {
  closeDb,
  createTables,
  getMeta,
  openDb,
  reconcileRulePacks,
  setMeta,
} from "../db";
import { configureResolver } from "../resolver";
import { initCodemap } from "../runtime";
import { readPreparedQuery } from "./query-freshness";
import { runCodemapIndex } from "./run-index";

const recipeSql = () =>
  readFileSync(
    new URL("../../templates/recipes/rule-violations.sql", import.meta.url),
    "utf8",
  );

/** Files referenced by rule-pack fixtures — `imports` / `calls` FK them. */
function seedFiles(db: ReturnType<typeof openDb>, paths: string[]) {
  for (const path of paths) {
    db.run(
      "INSERT OR IGNORE INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at) VALUES (?, 'h', 1, 1, 'typescript', 1, 1)",
      [path],
    );
  }
}

describe("rule packs — schema + reconciler", () => {
  let projectRoot: string;

  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), "rule-packs-"));
    initCodemap(resolveCodemapConfig(projectRoot, undefined));
    const db = openDb();
    try {
      createTables(db);
    } finally {
      closeDb(db);
    }
  });

  afterEach(() => {
    rmSync(projectRoot, { recursive: true, force: true });
  });

  it("starts empty when no rules configured", () => {
    const db = openDb();
    try {
      const imports = db
        .query<{ n: number }>("SELECT COUNT(*) AS n FROM banned_import_rules")
        .all();
      const calls = db
        .query<{ n: number }>("SELECT COUNT(*) AS n FROM banned_call_rules")
        .all();
      expect(imports[0]?.n).toBe(0);
      expect(calls[0]?.n).toBe(0);
    } finally {
      closeDb(db, { readonly: true });
    }
  });

  it("reconciles both kinds into their tables", () => {
    const db = openDb();
    try {
      reconcileRulePacks(db, [
        {
          kind: "banned-import",
          name: "no-lodash",
          from_glob: "src/**",
          source_glob: "lodash*",
          message: "Use native helpers.",
        },
        {
          kind: "banned-call",
          name: "no-eval",
          from_glob: "*",
          callee_glob: "eval",
          message: null,
        },
      ]);
      const imports = db
        .query(
          "SELECT name, from_glob, source_glob, message FROM banned_import_rules",
        )
        .all();
      const calls = db
        .query(
          "SELECT name, from_glob, callee_glob, message FROM banned_call_rules",
        )
        .all();
      expect(imports).toEqual([
        {
          name: "no-lodash",
          from_glob: "src/**",
          source_glob: "lodash*",
          message: "Use native helpers.",
        },
      ]);
      expect(calls).toEqual([
        {
          name: "no-eval",
          from_glob: "*",
          callee_glob: "eval",
          message: null,
        },
      ]);
    } finally {
      closeDb(db);
    }
  });

  it("replaces previous rules when config adds and removes entries", () => {
    const db = openDb();
    try {
      reconcileRulePacks(db, [
        {
          kind: "banned-import",
          name: "rule-a",
          from_glob: "a/*",
          source_glob: "a-dep",
          message: null,
        },
        {
          kind: "banned-call",
          name: "rule-b",
          from_glob: "b/*",
          callee_glob: "b()",
          message: null,
        },
      ]);
      reconcileRulePacks(db, [
        {
          kind: "banned-import",
          name: "rule-c",
          from_glob: "c/*",
          source_glob: "c-dep",
          message: null,
        },
      ]);
      const imports = db
        .query<{ name: string }>(
          "SELECT name FROM banned_import_rules ORDER BY name",
        )
        .all();
      const calls = db
        .query<{ name: string }>("SELECT name FROM banned_call_rules")
        .all();
      expect(imports).toEqual([{ name: "rule-c" }]);
      expect(calls).toEqual([]);
    } finally {
      closeDb(db);
    }
  });

  it("rolls back both tables on duplicate name — preserves prior good state", () => {
    const db = openDb();
    try {
      reconcileRulePacks(db, [
        {
          kind: "banned-import",
          name: "good-import",
          from_glob: "*",
          source_glob: "x",
          message: null,
        },
        {
          kind: "banned-call",
          name: "good-call",
          from_glob: "*",
          callee_glob: "y",
          message: null,
        },
      ]);
      expect(() =>
        reconcileRulePacks(db, [
          {
            kind: "banned-import",
            name: "dup",
            from_glob: "*",
            source_glob: "a",
            message: null,
          },
          {
            kind: "banned-import",
            name: "dup",
            from_glob: "*",
            source_glob: "b",
            message: null,
          },
        ]),
      ).toThrow();
      const imports = db
        .query<{ name: string }>(
          "SELECT name FROM banned_import_rules ORDER BY name",
        )
        .all();
      const calls = db
        .query<{ name: string }>(
          "SELECT name FROM banned_call_rules ORDER BY name",
        )
        .all();
      expect(imports).toEqual([{ name: "good-import" }]);
      expect(calls).toEqual([{ name: "good-call" }]);
    } finally {
      closeDb(db);
    }
  });
});

describe("rule-violations recipe", () => {
  let projectRoot: string;

  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), "rule-violations-"));
    initCodemap(resolveCodemapConfig(projectRoot, undefined));
    const db = openDb();
    try {
      createTables(db);
    } finally {
      closeDb(db);
    }
  });

  afterEach(() => {
    rmSync(projectRoot, { recursive: true, force: true });
  });

  it("returns banned-import rows with file, line, rule, kind, matched value, and message", () => {
    const db = openDb();
    try {
      seedFiles(db, ["src/ui/button.ts", "src/lib/log.ts"]);
      db.run(
        "INSERT INTO imports (file_path, source, resolved_path, specifiers, line_number) VALUES ('src/ui/button.ts', 'lodash/fp', NULL, '[]', 3), ('src/ui/button.ts', './log', 'src/lib/log.ts', '[]', 4), ('src/lib/log.ts', 'left-pad', NULL, '[]', 1)",
      );
      reconcileRulePacks(db, [
        {
          kind: "banned-import",
          name: "no-lodash",
          from_glob: "src/ui/*",
          source_glob: "lodash*",
          message: "Use native helpers.",
        },
        {
          kind: "banned-import",
          name: "no-local-log",
          from_glob: "src/**",
          // Matches the resolved path, not the relative specifier.
          source_glob: "src/lib/log.ts",
          message: null,
        },
      ]);
      const rows = db.query<Record<string, unknown>>(recipeSql()).all();
      expect(rows).toEqual([
        {
          file_path: "src/ui/button.ts",
          line: 4,
          line_start: 4,
          rule_name: "no-local-log",
          kind: "banned-import",
          matched_value: "src/lib/log.ts",
          matched_via: "import",
          message: null,
          reason: "banned_import_match",
          evidence_json:
            '[{"rule_name":"no-local-log","kind":"banned-import","source_glob":"src/lib/log.ts","matched_value":"src/lib/log.ts","matched_via":"import"}]',
        },
        {
          file_path: "src/ui/button.ts",
          line: 3,
          line_start: 3,
          rule_name: "no-lodash",
          kind: "banned-import",
          matched_value: "lodash/fp",
          matched_via: "import",
          message: "Use native helpers.",
          reason: "banned_import_match",
          evidence_json:
            '[{"rule_name":"no-lodash","kind":"banned-import","source_glob":"lodash*","matched_value":"lodash/fp","matched_via":"import"}]',
        },
      ]);
    } finally {
      closeDb(db);
    }
  });

  it("matches the specifier even when the import also resolved to a file", () => {
    const db = openDb();
    try {
      seedFiles(db, ["src/ui/button.ts", "src/lib/log.ts"]);
      db.run(
        "INSERT INTO imports (file_path, source, resolved_path, specifiers, line_number) VALUES ('src/ui/button.ts', './log', 'src/lib/log.ts', '[]', 4)",
      );
      reconcileRulePacks(db, [
        {
          kind: "banned-import",
          name: "no-local-log",
          from_glob: "src/**",
          // The rule names the specifier as written, not the resolved file.
          source_glob: "./log",
          message: null,
        },
      ]);
      const rows = db
        .query<{ file_path: string; line: number; matched_value: string }>(
          recipeSql(),
        )
        .all();
      expect(
        rows.map(({ file_path, line, matched_value }) => ({
          file_path,
          line,
          matched_value,
        })),
      ).toEqual([
        { file_path: "src/ui/button.ts", line: 4, matched_value: "./log" },
      ]);
    } finally {
      closeDb(db);
    }
  });

  it("honors file-scope and next-line suppressions", () => {
    const db = openDb();
    try {
      seedFiles(db, ["src/ui/button.ts", "src/server/db.ts"]);
      db.run(
        "INSERT INTO imports (file_path, source, resolved_path, specifiers, line_number) VALUES ('src/ui/button.ts', 'lodash', NULL, '[]', 2), ('src/ui/button.ts', 'lodash', NULL, '[]', 3), ('src/server/db.ts', 'lodash', NULL, '[]', 5)",
      );
      db.run(
        "INSERT INTO suppressions (file_path, line_number, recipe_id) VALUES ('src/ui/button.ts', 3, 'rule-violations'), ('src/server/db.ts', 0, 'rule-violations')",
      );
      reconcileRulePacks(db, [
        {
          kind: "banned-import",
          name: "no-lodash",
          from_glob: "src/**",
          source_glob: "lodash",
          message: null,
        },
      ]);
      const rows = db
        .query<{ file_path: string; line: number }>(recipeSql())
        .all();
      expect(
        rows.map((row) => ({ file_path: row.file_path, line: row.line })),
      ).toEqual([{ file_path: "src/ui/button.ts", line: 2 }]);
    } finally {
      closeDb(db);
    }
  });

  it("scopes banned-import matches by the `from` glob", () => {
    const db = openDb();
    try {
      seedFiles(db, ["src/ui/button.ts", "src/server/db.ts"]);
      db.run(
        "INSERT INTO imports (file_path, source, resolved_path, specifiers, line_number) VALUES ('src/ui/button.ts', 'lodash', NULL, '[]', 2), ('src/server/db.ts', 'lodash', NULL, '[]', 5)",
      );
      reconcileRulePacks(db, [
        {
          kind: "banned-import",
          name: "ui-no-lodash",
          from_glob: "src/ui/*",
          source_glob: "lodash",
          message: null,
        },
      ]);
      const rows = db
        .query<{ file_path: string; line: number }>(recipeSql())
        .all();
      expect(
        rows.map((row) => ({ file_path: row.file_path, line: row.line })),
      ).toEqual([{ file_path: "src/ui/button.ts", line: 2 }]);
    } finally {
      closeDb(db);
    }
  });

  it("returns banned-call rows and ignores non-matching callees and heuristic edges", () => {
    const db = openDb();
    try {
      seedFiles(db, ["src/consumer.ts"]);
      db.run(
        "INSERT INTO calls (file_path, caller_name, caller_scope, callee_name, line_start, column_start, column_end, provenance) VALUES ('src/consumer.ts', 'run', 'module', 'console.debug', 10, 2, 15, NULL), ('src/consumer.ts', 'run', 'module', 'console.debug', 11, 2, 15, 'heuristic'), ('src/consumer.ts', 'run', 'module', 'console.error', 12, 2, 15, 'ast'), ('src/consumer.ts', 'run', 'module', 'other.value', 13, 2, 10, NULL)",
      );
      reconcileRulePacks(db, [
        {
          kind: "banned-call",
          name: "no-console-debug",
          from_glob: "src/**",
          callee_glob: "console.debug",
          message: "Strip debug logging.",
        },
      ]);
      const rows = db.query<Record<string, unknown>>(recipeSql()).all();
      expect(rows).toEqual([
        {
          file_path: "src/consumer.ts",
          line: 10,
          line_start: 10,
          rule_name: "no-console-debug",
          kind: "banned-call",
          matched_value: "console.debug",
          matched_via: null,
          message: "Strip debug logging.",
          reason: "banned_call_match",
          evidence_json:
            '[{"rule_name":"no-console-debug","kind":"banned-call","callee_glob":"console.debug","matched_value":"console.debug"}]',
        },
      ]);
    } finally {
      closeDb(db);
    }
  });

  it("emits one row per re-export statement, not one per exported name", () => {
    const db = openDb();
    try {
      seedFiles(db, ["src/barrel.ts"]);
      // A wrapped `export {\n a,\n b,\n} from "banned"` — one row per exported
      // name, all sharing the statement start on line 1.
      db.run(
        "INSERT INTO exports (file_path, name, kind, is_default, re_export_source, line_start, line_end, column_start, column_end, is_re_export, statement_line_start) VALUES ('src/barrel.ts', 'a', 're-export', 0, 'banned', 2, 5, 2, 3, 1, 1), ('src/barrel.ts', 'b', 're-export', 0, 'banned', 3, 5, 2, 3, 1, 1)",
      );
      reconcileRulePacks(db, [
        {
          kind: "banned-import",
          name: "no-banned",
          from_glob: "src/**",
          source_glob: "banned",
          message: null,
        },
      ]);
      const rows = db.query<Record<string, unknown>>(recipeSql()).all();
      expect(rows).toEqual([
        {
          file_path: "src/barrel.ts",
          line: 1,
          line_start: 1,
          rule_name: "no-banned",
          kind: "banned-import",
          matched_value: "banned",
          matched_via: "re-export",
          message: null,
          reason: "banned_import_match",
          evidence_json:
            '[{"rule_name":"no-banned","kind":"banned-import","source_glob":"banned","matched_value":"banned","matched_via":"re-export"}]',
        },
      ]);
    } finally {
      closeDb(db);
    }
  });

  it("suppresses a re-export on its statement line", () => {
    const db = openDb();
    try {
      seedFiles(db, ["src/barrel.ts"]);
      db.run(
        "INSERT INTO exports (file_path, name, kind, is_default, re_export_source, line_start, line_end, column_start, column_end, is_re_export, statement_line_start) VALUES ('src/barrel.ts', 'a', 're-export', 0, 'banned', 3, 5, 2, 3, 1, 2), ('src/barrel.ts', 'b', 're-export', 0, 'banned', 4, 5, 2, 3, 1, 2)",
      );
      // The directive sits above `export {` — line 2 — not above each name.
      db.run(
        "INSERT INTO suppressions (file_path, line_number, recipe_id) VALUES ('src/barrel.ts', 2, 'rule-violations')",
      );
      reconcileRulePacks(db, [
        {
          kind: "banned-import",
          name: "no-banned",
          from_glob: "src/**",
          source_glob: "banned",
          message: null,
        },
      ]);
      expect(db.query(recipeSql()).all()).toEqual([]);
    } finally {
      closeDb(db);
    }
  });

  it("returns no rows for a rule with no matching imports or calls", () => {
    const db = openDb();
    try {
      seedFiles(db, ["src/consumer.ts"]);
      db.run(
        "INSERT INTO imports (file_path, source, resolved_path, specifiers, line_number) VALUES ('src/consumer.ts', './other', 'src/other.ts', '[]', 1)",
      );
      reconcileRulePacks(db, [
        {
          kind: "banned-import",
          name: "no-vue",
          from_glob: "src/**",
          source_glob: "vue",
          message: null,
        },
        {
          kind: "banned-call",
          name: "no-eval",
          from_glob: "src/**",
          callee_glob: "eval",
          message: null,
        },
      ]);
      expect(db.query(recipeSql()).all()).toEqual([]);
    } finally {
      closeDb(db);
    }
  });
});

describe("rule packs — index wiring", () => {
  let projectRoot: string;
  const gitEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith("GIT_") && !key.startsWith("HUSKY"),
    ),
  );
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: projectRoot, env: gitEnv });
    if (result.status !== 0) throw new Error(result.stderr.toString());
  };

  beforeEach(() => {
    projectRoot = realpathSync(mkdtempSync(join(tmpdir(), "rule-packs-idx-")));
    mkdirSync(join(projectRoot, "src"), { recursive: true });
    writeFileSync(
      join(projectRoot, "src", "consumer.ts"),
      'import get from "lodash";\nexport const value = get({}, "x");\nconsole.debug(value);\n',
    );
    git("init", "-q");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    git("config", "commit.gpgsign", "false");
    writeFileSync(join(projectRoot, ".gitignore"), ".codemap/\n");
    git("add", ".");
    git("commit", "-qm", "fixture");
    configureResolver(projectRoot, null);
  });

  afterEach(() => {
    rmSync(projectRoot, { recursive: true, force: true });
  });

  it("reconciles rules on a full index run", async () => {
    const config: CodemapUserConfig = {
      include: ["**/*.ts"],
      rules: [
        {
          kind: "banned-import",
          name: "no-lodash",
          from: "src/**",
          source: "lodash",
        },
      ],
    };
    initCodemap(resolveCodemapConfig(projectRoot, config));
    const db = openDb();
    try {
      await runCodemapIndex(db, { mode: "full", quiet: true });
      const rows = db
        .query<{ name: string; source_glob: string }>(
          "SELECT name, source_glob FROM banned_import_rules",
        )
        .all();
      expect(rows).toEqual([{ name: "no-lodash", source_glob: "lodash" }]);
    } finally {
      closeDb(db);
    }
  });

  it("repairs an index missing the rule tables on an incremental run", async () => {
    initCodemap(
      resolveCodemapConfig(projectRoot, {
        include: ["**/*.ts"],
        rules: [
          {
            kind: "banned-import",
            name: "no-lodash",
            from: "src/**",
            source: "lodash",
          },
        ],
      }),
    );
    const db = openDb();
    try {
      await runCodemapIndex(db, { mode: "full", quiet: true });
      // An index written before rule packs existed: the tables are absent,
      // everything else is current.
      db.run("DROP TABLE banned_import_rules");
      db.run("DROP TABLE banned_call_rules");

      const result = await runCodemapIndex(db, {
        mode: "incremental",
        quiet: true,
      });
      expect(result.mode).toBe("incremental");
      expect(
        db
          .query<{ name: string }>("SELECT name FROM banned_import_rules")
          .all(),
      ).toEqual([{ name: "no-lodash" }]);
      expect(
        db
          .query<{ n: number }>("SELECT COUNT(*) AS n FROM banned_call_rules")
          .get(),
      ).toEqual({ n: 0 });
    } finally {
      closeDb(db);
    }
  });

  it("auto-indexes when only the rules change", async () => {
    initCodemap(resolveCodemapConfig(projectRoot, { include: ["**/*.ts"] }));
    const first = openDb();
    try {
      await runCodemapIndex(first, { mode: "full", quiet: true });
      expect(first.query(recipeSql()).all()).toEqual([]);
    } finally {
      closeDb(first);
    }

    // Only generated artifacts under `.codemap/` are gitignored; the config
    // that declares `rules` is tracked source. The fingerprint is still what
    // catches a rule set that moved without a git diff to show it, so this
    // pass reconciles the tables before the query reads them.
    initCodemap(
      resolveCodemapConfig(projectRoot, {
        include: ["**/*.ts"],
        rules: [
          {
            kind: "banned-import",
            name: "no-lodash",
            from: "src/**",
            source: "lodash",
          },
        ],
      }),
    );
    const modes: string[] = [];
    const rows = await readPreparedQuery((freshness) => {
      modes.push(freshness?.auto_indexed?.mode ?? "none");
      const db = openDb();
      try {
        return db.query(recipeSql()).all();
      } finally {
        closeDb(db, { readonly: true });
      }
    });
    expect(modes).toEqual(["incremental"]);
    expect(rows.map((row) => (row as { rule_name: string }).rule_name)).toEqual(
      ["no-lodash"],
    );
  });

  it("honors codemap-ignore directives from indexed source", async () => {
    writeFileSync(
      join(projectRoot, "src", "suppressed-file.ts"),
      '// codemap-ignore-file rule-violations\nimport pad from "left-pad";\nexport const a = pad;\n',
    );
    writeFileSync(
      join(projectRoot, "src", "suppressed-line.ts"),
      '// codemap-ignore-next-line rule-violations\nimport pad from "left-pad";\nexport const b = pad;\n',
    );
    writeFileSync(
      join(projectRoot, "src", "reported.ts"),
      'import pad from "left-pad";\nexport const c = pad;\n',
    );
    initCodemap(
      resolveCodemapConfig(projectRoot, {
        include: ["**/*.ts"],
        rules: [
          {
            kind: "banned-import",
            name: "no-left-pad",
            from: "src/**",
            source: "left-pad",
          },
        ],
      }),
    );
    const db = openDb();
    try {
      await runCodemapIndex(db, { mode: "full", quiet: true });
      const rows = db
        .query<{ file_path: string; line: number }>(recipeSql())
        .all();
      expect(
        rows.map((row) => ({ file_path: row.file_path, line: row.line })),
      ).toEqual([{ file_path: "src/reported.ts", line: 1 }]);
    } finally {
      closeDb(db);
    }
  });

  it("records member callees with their object path", async () => {
    initCodemap(
      resolveCodemapConfig(projectRoot, {
        include: ["**/*.ts"],
        rules: [
          {
            kind: "banned-call",
            name: "no-console-debug",
            from: "src/**",
            callee: "console.debug",
          },
        ],
      }),
    );
    const db = openDb();
    try {
      await runCodemapIndex(db, { mode: "full", quiet: true });
      const rows = db
        .query<{ file_path: string; line: number; matched_value: string }>(
          recipeSql(),
        )
        .all();
      expect(
        rows.map(({ file_path, line, matched_value }) => ({
          file_path,
          line,
          matched_value,
        })),
      ).toEqual([
        {
          file_path: "src/consumer.ts",
          line: 3,
          matched_value: "console.debug",
        },
      ]);
    } finally {
      closeDb(db);
    }
  });

  it("matches barrel re-exports of a banned module", async () => {
    writeFileSync(
      join(projectRoot, "src", "barrel.ts"),
      'export { default } from "left-pad";\nexport * from "left-pad/fp";\n',
    );
    initCodemap(
      resolveCodemapConfig(projectRoot, {
        include: ["**/*.ts"],
        rules: [
          {
            kind: "banned-import",
            name: "no-left-pad",
            from: "src/**",
            source: "left-pad*",
          },
        ],
      }),
    );
    const db = openDb();
    try {
      await runCodemapIndex(db, { mode: "full", quiet: true });
      const rows = db
        .query<{ file_path: string; line: number; matched_value: string }>(
          recipeSql(),
        )
        .all();
      expect(
        rows.map(({ file_path, line, matched_value }) => ({
          file_path,
          line,
          matched_value,
        })),
      ).toEqual([
        { file_path: "src/barrel.ts", line: 1, matched_value: "left-pad" },
        { file_path: "src/barrel.ts", line: 2, matched_value: "left-pad/fp" },
      ]);
    } finally {
      closeDb(db);
    }
  });

  it("matches barrel re-exports by their resolved path", async () => {
    writeFileSync(
      join(projectRoot, "src", "secret.ts"),
      "export const secret = 1;\n",
    );
    writeFileSync(
      join(projectRoot, "src", "barrel.ts"),
      'export { secret } from "./secret";\n',
    );
    initCodemap(
      resolveCodemapConfig(projectRoot, {
        include: ["**/*.ts"],
        rules: [
          {
            kind: "banned-import",
            name: "no-secret",
            from: "src/**",
            // Names the resolved file, not the `./secret` specifier.
            source: "src/secret.ts",
          },
        ],
      }),
    );
    const db = openDb();
    try {
      await runCodemapIndex(db, { mode: "full", quiet: true });
      const rows = db
        .query<{ file_path: string; line: number; matched_value: string }>(
          recipeSql(),
        )
        .all();
      expect(
        rows.map(({ file_path, line, matched_value }) => ({
          file_path,
          line,
          matched_value,
        })),
      ).toEqual([
        {
          file_path: "src/barrel.ts",
          line: 1,
          matched_value: "src/secret.ts",
        },
      ]);
    } finally {
      closeDb(db);
    }
  });

  it("collapses a wrapped multi-name re-export into one row at the statement line", async () => {
    writeFileSync(
      join(projectRoot, "src", "barrel.ts"),
      'export {\n  default,\n  pad,\n} from "left-pad";\n',
    );
    initCodemap(
      resolveCodemapConfig(projectRoot, {
        include: ["**/*.ts"],
        rules: [
          {
            kind: "banned-import",
            name: "no-left-pad",
            from: "src/**",
            source: "left-pad",
          },
        ],
      }),
    );
    const db = openDb();
    try {
      await runCodemapIndex(db, { mode: "full", quiet: true });
      const rows = db
        .query<{ file_path: string; line: number }>(recipeSql())
        .all();
      expect(rows.map(({ file_path, line }) => ({ file_path, line }))).toEqual([
        { file_path: "src/barrel.ts", line: 1 },
      ]);
    } finally {
      closeDb(db);
    }
  });

  it("suppresses a wrapped re-export from a next-line directive above `export {`", async () => {
    writeFileSync(
      join(projectRoot, "src", "barrel.ts"),
      '// codemap-ignore-next-line rule-violations\nexport {\n  default,\n  pad,\n} from "left-pad";\n',
    );
    initCodemap(
      resolveCodemapConfig(projectRoot, {
        include: ["**/*.ts"],
        rules: [
          {
            kind: "banned-import",
            name: "no-left-pad",
            from: "src/**",
            source: "left-pad",
          },
        ],
      }),
    );
    const db = openDb();
    try {
      await runCodemapIndex(db, { mode: "full", quiet: true });
      expect(db.query(recipeSql()).all()).toEqual([]);
    } finally {
      closeDb(db);
    }
  });

  it("back-fills the rule tables once from a legacy three-part fingerprint", async () => {
    initCodemap(
      resolveCodemapConfig(projectRoot, {
        include: ["**/*.ts"],
        rules: [
          {
            kind: "banned-import",
            name: "no-lodash",
            from: "src/**",
            source: "lodash",
          },
        ],
      }),
    );
    const setup = openDb();
    try {
      await runCodemapIndex(setup, { mode: "full", quiet: true });
      // An index written before `rules` joined `meta.index_fingerprint`: the
      // parts are `<extraction>:<boundaries>:<churn>` and the rule tables were
      // never reconciled.
      const parts = getMeta(setup, "index_fingerprint")!.split(":");
      expect(parts.length).toBe(4);
      setMeta(
        setup,
        "index_fingerprint",
        [parts[0], parts[1], parts[3]].join(":"),
      );
      setup.run("DELETE FROM banned_import_rules");
      setup.run("DELETE FROM banned_call_rules");
      expect(
        setup
          .query<{ n: number }>("SELECT COUNT(*) AS n FROM banned_import_rules")
          .get(),
      ).toEqual({ n: 0 });
    } finally {
      closeDb(setup);
    }

    const modes: string[] = [];
    const rulesAfterPass = await readPreparedQuery((freshness) => {
      modes.push(freshness?.auto_indexed?.mode ?? "none");
      const db = openDb();
      try {
        return db
          .query<{ name: string }>("SELECT name FROM banned_import_rules")
          .all();
      } finally {
        closeDb(db, { readonly: true });
      }
    });
    expect(modes).toEqual(["incremental"]);
    expect(rulesAfterPass).toEqual([{ name: "no-lodash" }]);

    // The back-fill persists the four-part fingerprint: no second pass.
    const second = await readPreparedQuery((freshness) => {
      modes.push(freshness?.auto_indexed?.mode ?? "none");
      return null;
    });
    expect(second).toBeNull();
    expect(modes).toEqual(["incremental", "none"]);
  });

  it("keeps rules in sync on an incremental run after a config change", async () => {
    initCodemap(
      resolveCodemapConfig(projectRoot, {
        include: ["**/*.ts"],
        rules: [
          {
            kind: "banned-import",
            name: "rule-old",
            from: "src/**",
            source: "lodash",
          },
        ],
      }),
    );
    const db = openDb();
    try {
      await runCodemapIndex(db, { mode: "full", quiet: true });
      const first = db
        .query<{ name: string }>("SELECT name FROM banned_import_rules")
        .all();
      expect(first).toEqual([{ name: "rule-old" }]);

      initCodemap(
        resolveCodemapConfig(projectRoot, {
          include: ["**/*.ts"],
          rules: [
            {
              kind: "banned-call",
              name: "rule-new",
              from: "src/**",
              callee: "console.debug",
            },
          ],
        }),
      );
      const result = await runCodemapIndex(db, {
        mode: "incremental",
        quiet: true,
      });
      expect(result.mode).toBe("incremental");
      const imports = db
        .query<{ name: string }>("SELECT name FROM banned_import_rules")
        .all();
      const calls = db
        .query<{ name: string }>("SELECT name FROM banned_call_rules")
        .all();
      expect(imports).toEqual([]);
      expect(calls).toEqual([{ name: "rule-new" }]);
    } finally {
      closeDb(db);
    }
  });
});
