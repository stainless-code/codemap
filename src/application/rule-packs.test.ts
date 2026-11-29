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
import { closeDb, createTables, openDb, reconcileRulePacks } from "../db";
import { configureResolver } from "../resolver";
import { initCodemap } from "../runtime";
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
          message: null,
          reason: "banned_import_match",
          evidence_json:
            '[{"rule_name":"no-local-log","kind":"banned-import","source_glob":"src/lib/log.ts","matched_value":"src/lib/log.ts"}]',
        },
        {
          file_path: "src/ui/button.ts",
          line: 3,
          line_start: 3,
          rule_name: "no-lodash",
          kind: "banned-import",
          matched_value: "lodash/fp",
          message: "Use native helpers.",
          reason: "banned_import_match",
          evidence_json:
            '[{"rule_name":"no-lodash","kind":"banned-import","source_glob":"lodash*","matched_value":"lodash/fp"}]',
        },
      ]);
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
