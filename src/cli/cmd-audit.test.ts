import { describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveAuditBaselines } from "../application/audit-engine";
import { createTables, upsertQueryBaseline } from "../db";
import type { CodemapDatabase } from "../db";
import { openCodemapDatabase } from "../sqlite-db";
import { parseAuditRest } from "./cmd-audit";

function freshDb(): CodemapDatabase {
  const db = openCodemapDatabase(":memory:");
  createTables(db);
  return db;
}

function emptyBaseline(db: CodemapDatabase, name: string) {
  upsertQueryBaseline(db, {
    name,
    recipe_id: null,
    sql: "SELECT 1",
    rows_json: "[]",
    row_count: 0,
    git_ref: null,
    created_at: 1,
  });
}

describe("parseAuditRest", () => {
  it("errors when no flags given", () => {
    const r = parseAuditRest(["audit"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error")
      expect(r.message).toContain("missing snapshot source");
  });

  it("returns help on --help / -h", () => {
    expect(parseAuditRest(["audit", "--help"]).kind).toBe("help");
    expect(parseAuditRest(["audit", "-h"]).kind).toBe("help");
  });

  it("parses --baseline <prefix> (auto-resolve sugar)", () => {
    const r = parseAuditRest(["audit", "--baseline", "base"]);
    expect(r).toEqual({
      kind: "run",
      baselinePrefix: "base",
      base: undefined,
      perDelta: {},
      format: "text",
      ci: false,
      summary: false,
      noIndex: false,
    });
  });

  it("parses --baseline=<prefix>", () => {
    const r = parseAuditRest(["audit", "--baseline=base"]);
    expect(r).toEqual({
      kind: "run",
      baselinePrefix: "base",
      base: undefined,
      perDelta: {},
      format: "text",
      ci: false,
      summary: false,
      noIndex: false,
    });
  });

  it("parses each per-delta --<key>-baseline flag", () => {
    const r = parseAuditRest([
      "audit",
      "--files-baseline",
      "X",
      "--dependencies-baseline",
      "Y",
      "--deprecated-baseline",
      "Z",
    ]);
    expect(r).toEqual({
      kind: "run",
      baselinePrefix: undefined,
      base: undefined,
      perDelta: { files: "X", dependencies: "Y", deprecated: "Z" },
      format: "text",
      ci: false,
      summary: false,
      noIndex: false,
    });
  });

  it("parses --baseline + per-delta override (mixed mode)", () => {
    const r = parseAuditRest([
      "audit",
      "--baseline",
      "base",
      "--dependencies-baseline",
      "experimental-deps",
    ]);
    expect(r).toEqual({
      kind: "run",
      baselinePrefix: "base",
      base: undefined,
      perDelta: { dependencies: "experimental-deps" },
      format: "text",
      ci: false,
      summary: false,
      noIndex: false,
    });
  });

  it("parses --json as shortcut for --format json", () => {
    const r = parseAuditRest([
      "audit",
      "--json",
      "--summary",
      "--no-index",
      "--baseline",
      "base",
    ]);
    if (r.kind !== "run") throw new Error("expected run");
    expect(r.format).toBe("json");
    expect(r.summary).toBe(true);
    expect(r.noIndex).toBe(true);
    expect(r.baselinePrefix).toBe("base");
  });

  it("parses --format sarif", () => {
    const r = parseAuditRest([
      "audit",
      "--format",
      "sarif",
      "--baseline",
      "base",
    ]);
    if (r.kind !== "run") throw new Error("expected run");
    expect(r.format).toBe("sarif");
  });

  it("parses --format=json (equals form)", () => {
    const r = parseAuditRest(["audit", "--format=json", "--baseline", "base"]);
    if (r.kind !== "run") throw new Error("expected run");
    expect(r.format).toBe("json");
  });

  it("rejects unknown --format value", () => {
    const r = parseAuditRest([
      "audit",
      "--format",
      "yaml",
      "--baseline",
      "base",
    ]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("yaml");
  });

  it("rejects --json + --format sarif (contradiction)", () => {
    const r = parseAuditRest([
      "audit",
      "--json",
      "--format",
      "sarif",
      "--baseline",
      "base",
    ]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("--json");
  });

  it("accepts --json + --format json (redundant but consistent)", () => {
    const r = parseAuditRest([
      "audit",
      "--json",
      "--format",
      "json",
      "--baseline",
      "base",
    ]);
    if (r.kind !== "run") throw new Error("expected run");
    expect(r.format).toBe("json");
  });

  it("parses --ci as alias for --format sarif + ci flag", () => {
    const r = parseAuditRest(["audit", "--ci", "--baseline", "base"]);
    if (r.kind !== "run") throw new Error("expected run");
    expect(r.format).toBe("sarif");
    expect(r.ci).toBe(true);
  });

  it("rejects --ci + --json (mutually exclusive aliases)", () => {
    const r = parseAuditRest(["audit", "--ci", "--json", "--baseline", "base"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("--ci");
  });

  it("rejects --ci + --format json (contradicting alias)", () => {
    const r = parseAuditRest([
      "audit",
      "--ci",
      "--format",
      "json",
      "--baseline",
      "base",
    ]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("--ci");
  });

  it("accepts --ci + --format sarif (redundant but consistent)", () => {
    const r = parseAuditRest([
      "audit",
      "--ci",
      "--format",
      "sarif",
      "--baseline",
      "base",
    ]);
    if (r.kind !== "run") throw new Error("expected run");
    expect(r.format).toBe("sarif");
    expect(r.ci).toBe(true);
  });

  it("errors when --baseline has no value", () => {
    const r = parseAuditRest(["audit", "--baseline"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("--baseline");
  });

  it("errors when --baseline= has empty value", () => {
    const r = parseAuditRest(["audit", "--baseline="]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("non-empty");
  });

  it("errors when --files-baseline has no value", () => {
    const r = parseAuditRest(["audit", "--files-baseline"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("--files-baseline");
  });

  it("errors when --baseline gets an empty-string value (two-token form)", () => {
    const r = parseAuditRest(["audit", "--baseline", ""]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("--baseline");
  });

  it("errors when --files-baseline gets a whitespace-only value", () => {
    const r = parseAuditRest(["audit", "--files-baseline", "   "]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("--files-baseline");
  });

  it("errors on unknown options", () => {
    const r = parseAuditRest(["audit", "--unknown", "x", "--baseline", "n"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("--unknown");
  });

  it("parses --base <ref> alone", () => {
    const r = parseAuditRest(["audit", "--base", "origin/main"]);
    expect(r).toEqual({
      kind: "run",
      baselinePrefix: undefined,
      base: "origin/main",
      perDelta: {},
      format: "text",
      ci: false,
      summary: false,
      noIndex: false,
    });
  });

  it("parses --base=<ref>", () => {
    const r = parseAuditRest(["audit", "--base=HEAD~3"]);
    if (r.kind !== "run") throw new Error("expected run");
    expect(r.base).toBe("HEAD~3");
  });

  it("rejects --base + --baseline (mutually exclusive)", () => {
    const r = parseAuditRest([
      "audit",
      "--base",
      "origin/main",
      "--baseline",
      "pr",
    ]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") {
      expect(r.message).toContain("mutually exclusive");
    }
  });

  it("allows --base + per-delta override (composes)", () => {
    const r = parseAuditRest([
      "audit",
      "--base",
      "origin/main",
      "--files-baseline",
      "pre-refactor",
    ]);
    if (r.kind !== "run") throw new Error("expected run");
    expect(r.base).toBe("origin/main");
    expect(r.perDelta).toEqual({ files: "pre-refactor" });
  });

  it("errors when --base has no value", () => {
    const r = parseAuditRest(["audit", "--base"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("--base");
  });

  it("errors when --base= has empty value", () => {
    const r = parseAuditRest(["audit", "--base="]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("non-empty");
  });

  it("errors when --base gets an empty-string value (two-token form)", () => {
    const r = parseAuditRest(["audit", "--base", ""]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("--base");
  });
});

describe("resolveAuditBaselines", () => {
  it("auto-resolves <prefix>-<delta> for slots that exist in query_baselines", () => {
    const db = freshDb();
    try {
      emptyBaseline(db, "base-files");
      emptyBaseline(db, "base-deprecated");
      // No "base-dependencies" — slot stays absent.
      const map = resolveAuditBaselines({
        db,
        baselinePrefix: "base",
        perDelta: {},
      });
      expect(map).toEqual({
        files: "base-files",
        deprecated: "base-deprecated",
      });
    } finally {
      db.close();
    }
  });

  it("per-delta flags override auto-resolved slots", () => {
    const db = freshDb();
    try {
      emptyBaseline(db, "base-files");
      emptyBaseline(db, "base-dependencies");
      emptyBaseline(db, "experimental-deps");
      const map = resolveAuditBaselines({
        db,
        baselinePrefix: "base",
        perDelta: { dependencies: "experimental-deps" },
      });
      expect(map).toEqual({
        files: "base-files",
        dependencies: "experimental-deps",
      });
    } finally {
      db.close();
    }
  });

  it("uses only per-delta flags when no prefix is given", () => {
    const db = freshDb();
    try {
      emptyBaseline(db, "X");
      const map = resolveAuditBaselines({
        db,
        baselinePrefix: undefined,
        perDelta: { files: "X" },
      });
      expect(map).toEqual({ files: "X" });
    } finally {
      db.close();
    }
  });

  it("returns empty map when prefix matches nothing AND no per-delta flags", () => {
    const db = freshDb();
    try {
      const map = resolveAuditBaselines({
        db,
        baselinePrefix: "nonexistent",
        perDelta: {},
      });
      expect(map).toEqual({});
    } finally {
      db.close();
    }
  });
});

describe("audit --base in a subfolder project", () => {
  it("reports project-relative paths when the project folder sits in a repository", () => {
    const repo = mkdtempSync(join(tmpdir(), "codemap-audit-sub-"));
    try {
      const project = join(repo, "packages", "app");
      const env = Object.fromEntries(
        Object.entries(process.env).filter(
          ([name]) => !name.startsWith("GIT_"),
        ),
      );
      const git = (...args: string[]) => {
        const r = Bun.spawnSync(["git", ...args], { cwd: repo, env });
        if (r.exitCode !== 0) throw new Error(r.stderr.toString());
        return r.stdout.toString().trim();
      };
      const commit = (message: string) => {
        git(
          "-c",
          "user.name=Audit Test",
          "-c",
          "user.email=audit@example.com",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "-q",
          "-m",
          message,
        );
      };
      git("init", "-q", "-b", "main");
      mkdirSync(join(project, "src"), { recursive: true });
      writeFileSync(join(project, "src", "a.ts"), "export const a = 1;\n");
      writeFileSync(join(repo, "other.txt"), "other\n");
      git("add", "-A", "--", "packages", "other.txt");
      commit("base");
      rmSync(join(project, "src", "a.ts"));
      writeFileSync(join(project, "src", "b.ts"), "export const b = 2;\n");
      git("add", "-A", "--", "packages");
      commit("head");

      const entry = join(import.meta.dir, "..", "index.ts");
      const run = (...args: string[]) =>
        Bun.spawnSync([process.execPath, entry, "--root", project, ...args], {
          env: { ...process.env },
        });
      expect(run("--full").exitCode).toBe(0);
      const result = run("audit", "--base", "HEAD~1", "--json");
      expect(result.exitCode).toBe(0);
      const payload = JSON.parse(result.stdout.toString());
      expect(payload.error).toBeUndefined();
      expect(payload.deltas.files.added).toEqual([
        { path: "src/b.ts", attribution: "introduced" },
      ]);
      expect(payload.deltas.files.removed).toEqual([{ path: "src/a.ts" }]);
      expect(existsSync(join(project, ".codemap", "audit-cache"))).toBe(true);
      expect(existsSync(join(repo, ".codemap", "audit-cache"))).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  function monorepo(commits: Array<Record<string, string>>): {
    repo: string;
    project: string;
  } {
    const repo = mkdtempSync(join(tmpdir(), "codemap-audit-mono-"));
    const project = join(repo, "packages", "app");
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
    );
    const git = (...args: string[]) => {
      const r = Bun.spawnSync(["git", ...args], { cwd: repo, env });
      if (r.exitCode !== 0) throw new Error(r.stderr.toString());
      return r.stdout.toString().trim();
    };
    git("init", "-q", "-b", "main");
    for (const [index, files] of commits.entries()) {
      for (const [rel, content] of Object.entries(files)) {
        const abs = join(repo, rel);
        mkdirSync(join(abs, ".."), { recursive: true });
        writeFileSync(abs, content);
      }
      git("add", "-A");
      git(
        "-c",
        "user.name=Audit Test",
        "-c",
        "user.email=audit@example.com",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-q",
        "-m",
        `commit ${index}`,
      );
    }
    return { repo, project };
  }

  function auditPayload(project: string, ref: string): Record<string, any> {
    const entry = join(import.meta.dir, "..", "index.ts");
    const run = (...args: string[]) =>
      Bun.spawnSync([process.execPath, entry, "--root", project, ...args], {
        env: { ...process.env },
      });
    expect(run("--full").exitCode).toBe(0);
    const result = run("audit", "--base", ref, "--json");
    expect(result.exitCode).toBe(0);
    const payload = JSON.parse(result.stdout.toString());
    expect(payload.error).toBeUndefined();
    return payload;
  }

  function expectNoDeltas(payload: Record<string, any>): void {
    for (const key of ["files", "dependencies", "deprecated"]) {
      expect(payload.deltas[key].added).toEqual([]);
      expect(payload.deltas[key].removed).toEqual([]);
    }
  }

  const aliasBase = (targets: string) =>
    JSON.stringify({
      compilerOptions: {
        baseUrl: ".",
        paths: { "@app/*": [targets] },
      },
    });

  it("sees the same imports at head and base when the tsconfig extends a file above the project", () => {
    const { repo, project } = monorepo([
      {
        "tsconfig.base.json": aliasBase("packages/app/src/*"),
        "packages/app/tsconfig.json":
          '{"extends":"../../tsconfig.base.json","compilerOptions":{}}\n',
        "packages/app/src/a.ts":
          'import { b } from "@app/b";\nexport const a = b;\n',
        "packages/app/src/b.ts": "export const b = 1;\n",
      },
    ]);
    try {
      expectNoDeltas(auditPayload(project, "HEAD"));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("follows an extends to a sibling folder", () => {
    const { repo, project } = monorepo([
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
    try {
      expectNoDeltas(auditPayload(project, "HEAD"));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("follows an extends array that reaches above the project", () => {
    const { repo, project } = monorepo([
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
    try {
      expectNoDeltas(auditPayload(project, "HEAD"));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("follows a chain of two extends above the project", () => {
    const { repo, project } = monorepo([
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
    try {
      expectNoDeltas(auditPayload(project, "HEAD"));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("builds the base index from the base commit's tsconfig above the project", () => {
    const appFiles = {
      "packages/app/tsconfig.json":
        '{"extends":"../../tsconfig.base.json","compilerOptions":{}}\n',
      "packages/app/src/a.ts":
        'import { b } from "@app/b";\nexport const a = b;\n',
      "packages/app/src/b.ts": "export const b = 1;\n",
    };
    const { repo, project } = monorepo([
      { ...appFiles, "tsconfig.base.json": aliasBase("packages/app/src/*") },
      {
        "tsconfig.base.json": aliasBase("packages/app/src2/*"),
        "packages/app/src2/b.ts": "export const b = 2;\n",
      },
    ]);
    try {
      const payload = auditPayload(project, "HEAD~1");
      expect(payload.deltas.dependencies.removed).toEqual([
        { from_path: "src/a.ts", to_path: "src/b.ts" },
      ]);
      expect(payload.deltas.dependencies.added).toEqual([
        {
          from_path: "src/a.ts",
          to_path: "src2/b.ts",
          attribution: "introduced",
        },
      ]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("ignores an alias that points outside the project on both sides", () => {
    const { repo, project } = monorepo([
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
    try {
      expectNoDeltas(auditPayload(project, "HEAD"));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
