import { describe, expect, it, beforeEach, afterEach, spyOn } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import {
  DEFAULT_EXCLUDE_DIR_NAMES,
  DEFAULT_INCLUDE_PATTERNS,
  loadUserConfig,
  resolveCodemapConfig,
} from "./config";
import { defineConfig, parseCodemapUserConfig } from "./config-schema";
import type { CodemapUserConfig } from "./config-schema";
import { canCreateSymlinks } from "./test/symlink-capable";

describe("parseCodemapUserConfig / defineConfig", () => {
  it("accepts an empty object", () => {
    expect(parseCodemapUserConfig({})).toEqual({});
  });

  it("rejects non-objects", () => {
    expect(() => parseCodemapUserConfig(null)).toThrow(TypeError);
    expect(() => parseCodemapUserConfig([])).toThrow(TypeError);
    expect(() => parseCodemapUserConfig("x")).toThrow(TypeError);
  });

  it("rejects unknown keys", () => {
    expect(() =>
      parseCodemapUserConfig({ include: ["**/*.ts"], extra: 1 }),
    ).toThrow(/Unrecognized key|extra/i);
  });

  it("rejects wrong array element types", () => {
    expect(() =>
      parseCodemapUserConfig({ include: ["**/*.ts", 1 as unknown as string] }),
    ).toThrow(/include/);
  });

  it("defineConfig leaves the check to the load of the file", () => {
    const config = { bad: true } as CodemapUserConfig;
    expect(defineConfig(config)).toBe(config);
  });

  it("rejects unimplemented clone modes at config resolution", () => {
    expect(() =>
      parseCodemapUserConfig({ clones: { mode: "renamed" } }),
    ).toThrow(TypeError);
    expect(() => parseCodemapUserConfig({ clones: { mode: "loose" } })).toThrow(
      TypeError,
    );
    expect(() =>
      parseCodemapUserConfig({ clones: { mode: "renamed" } }),
    ).toThrow(/strict/);
  });

  it("rejects duplicate gate names", () => {
    expect(() =>
      parseCodemapUserConfig({
        gates: [
          { name: "same", recipe: "fan-in", level: "error" },
          { name: "same", recipe: "fan-in", level: "error" },
        ],
      }),
    ).toThrow(/Duplicate gate name "same" \(also at gates\.0\)/);
  });

  it("rejects duplicate boundary names", () => {
    expect(() =>
      parseCodemapUserConfig({
        boundaries: [
          { name: "same", from_glob: "a/**", to_glob: "b/**" },
          { name: "same", from_glob: "c/**", to_glob: "d/**" },
        ],
      }),
    ).toThrow(/Duplicate boundary rule name "same" \(also at boundaries\.0\)/);
  });
});

describe("resolveCodemapConfig", () => {
  let dir: string;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "codemap-cfg-")));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("defaults database path and include patterns", () => {
    const r = resolveCodemapConfig(dir, undefined);
    expect(r.root).toBe(dir);
    expect(r.stateDir).toBe(join(dir, ".codemap"));
    expect(r.databasePath).toBe(join(dir, ".codemap", "index.db"));
    expect(r.include.length).toBe(DEFAULT_INCLUDE_PATTERNS.length);
    expect(r.excludeDirNames.has("node_modules")).toBe(true);
  });

  it.skipIf(!canCreateSymlinks())(
    "canonicalizes a symlinked state dir passed through by the bootstrap",
    () => {
      symlinkSync(dir, join(dir, "..", `${basename(dir)}-link`), "dir");
      const linked = join(dir, "..", `${basename(dir)}-link`);
      try {
        const r = resolveCodemapConfig(linked, undefined, {
          stateDir: join(linked, ".codemap"),
        });
        expect(r.root).toBe(dir);
        expect(r.stateDir).toBe(join(dir, ".codemap"));
      } finally {
        rmSync(linked, { force: true });
      }
    },
  );

  it("uses the nearest tsconfig of each file by default", () => {
    expect(resolveCodemapConfig(dir, undefined).tsconfigPath).toBe("auto");
  });

  it("forces tsconfigPath null when user passes null", () => {
    writeFileSync(join(dir, "tsconfig.json"), "{}");
    const r = resolveCodemapConfig(dir, { tsconfigPath: null });
    expect(r.tsconfigPath).toBeNull();
  });

  it("rejects a tsconfigPath that does not exist", () => {
    expect(() =>
      resolveCodemapConfig(dir, { tsconfigPath: "nope.json" }),
    ).toThrow(/tsconfigPath "nope.json" does not exist/);
  });

  it("rejects a tsconfigPath that is a folder", () => {
    mkdirSync(join(dir, "tsconfig-dir"), { recursive: true });
    expect(() =>
      resolveCodemapConfig(dir, { tsconfigPath: "tsconfig-dir" }),
    ).toThrow(/tsconfigPath "tsconfig-dir" is a folder/);
  });

  it("rejects a tsconfigPath that is not a tsconfig", () => {
    writeFileSync(join(dir, "tsconfig.json"), "not json");
    expect(() =>
      resolveCodemapConfig(dir, { tsconfigPath: "tsconfig.json" }),
    ).toThrow(/tsconfigPath "tsconfig.json" is not readable as a tsconfig/);
  });

  it("resolves explicit tsconfigPath", () => {
    writeFileSync(join(dir, "tsconfig.json"), "{}");
    writeFileSync(join(dir, "tsconfig.app.json"), "{}");
    const r = resolveCodemapConfig(dir, { tsconfigPath: "tsconfig.app.json" });
    expect(r.tsconfigPath).toBe(join(dir, "tsconfig.app.json"));
  });

  it("uses custom databasePath and include", () => {
    const user: CodemapUserConfig = {
      databasePath: "data.db",
      include: ["**/*.ts"],
    };
    const r = resolveCodemapConfig(dir, user);
    expect(r.databasePath).toBe(join(dir, "data.db"));
    expect(r.include).toEqual(["**/*.ts"]);
  });

  it("ephemeral wins over a user-config databasePath", () => {
    const r = resolveCodemapConfig(
      dir,
      { databasePath: "data.db" },
      { ephemeral: true },
    );
    expect(r.ephemeral).toBe(true);
    expect(r.databasePath).toBe(":memory:");
  });

  it("the CLI flag wins over the config file and says so", () => {
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => errors.push(args.join(" "));
    try {
      const r = resolveCodemapConfig(
        dir,
        { clones: { enabled: false } },
        { clonesCli: true },
      );
      expect(r.clones.enabled).toBe(true);
    } finally {
      console.error = original;
    }
    expect(errors.join("\n")).toContain("CLI override");
  });

  it("replaces default excludeDirNames when user provides a list", () => {
    const r = resolveCodemapConfig(dir, undefined);
    expect(r.excludeDirNames.has("dist")).toBe(true);
    const r2 = resolveCodemapConfig(dir, { excludeDirNames: ["custom"] });
    expect(r2.excludeDirNames.has("custom")).toBe(true);
    expect(r2.excludeDirNames.has("node_modules")).toBe(false);
  });

  it("honors explicit empty include (no default patterns)", () => {
    const r = resolveCodemapConfig(dir, { include: [] });
    expect(r.include).toEqual([]);
    expect(r.include).not.toEqual(DEFAULT_INCLUDE_PATTERNS);
  });

  it("honors explicit empty excludeDirNames (no default exclusions)", () => {
    const r = resolveCodemapConfig(dir, { excludeDirNames: [] });
    expect([...r.excludeDirNames]).toEqual([]);
    expect(r.excludeDirNames).not.toEqual(DEFAULT_EXCLUDE_DIR_NAMES);
  });

  it("defaults churn halfLifeDays and null since/file", () => {
    const r = resolveCodemapConfig(dir, undefined);
    expect(r.churn.halfLifeDays).toBe(90);
    expect(r.churn.since).toBeNull();
    expect(r.churn.file).toBeNull();
  });

  it("resolves churn config and CLI since override", () => {
    const r = resolveCodemapConfig(
      dir,
      { churn: { halfLifeDays: 30, since: "v1.0.0" } },
      { churnSinceCli: "abc123" },
    );
    expect(r.churn.halfLifeDays).toBe(30);
    expect(r.churn.since).toBe("abc123");
  });

  it("resolves churn.file to absolute path", () => {
    const r = resolveCodemapConfig(dir, {
      churn: { file: "churn-data.json" },
    });
    expect(r.churn.file).toBe(join(dir, "churn-data.json"));
  });

  it("defaults boundaries to []", () => {
    const r = resolveCodemapConfig(dir, undefined);
    expect(r.boundaries).toEqual([]);
  });

  it("passes through declared boundaries with default action='deny'", () => {
    const r = resolveCodemapConfig(dir, {
      boundaries: [
        {
          name: "ui-cant-touch-server",
          from_glob: "src/ui/**",
          to_glob: "src/server/**",
        },
      ],
    });
    expect(r.boundaries).toEqual([
      {
        name: "ui-cant-touch-server",
        from_glob: "src/ui/**",
        to_glob: "src/server/**",
        action: "deny",
      },
    ]);
  });

  it("goes on without a removed setting and says why", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const synthesis = { heuristicCalls: true };
      expect(
        parseCodemapUserConfig({ synthesis, fts5: true, autoIndex: false }),
      ).toEqual({ autoIndex: false });
      expect(warn.mock.calls).toEqual([
        [
          expect.stringMatching(
            /"synthesis" has no effect any more\. Codemap no longer guesses calls.+Delete it\.$/,
          ),
        ],
        [
          expect.stringMatching(
            /"fts5" has no effect any more\. `codemap search <text>` finds a text.+Delete it\.$/,
          ),
        ],
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it("rejects unknown action values", () => {
    expect(() =>
      parseCodemapUserConfig({
        boundaries: [
          {
            name: "x",
            from_glob: "a",
            to_glob: "b",
            action: "warn" as unknown as "deny",
          },
        ],
      }),
    ).toThrow(/action/);
  });

  it("defaults rules to []", () => {
    const r = resolveCodemapConfig(dir, undefined);
    expect(r.rules).toEqual([]);
  });

  it("resolves rule packs with from='*' and message=null defaults", () => {
    const r = resolveCodemapConfig(dir, {
      rules: [
        {
          kind: "banned-import",
          name: "no-lodash",
          source: "lodash*",
        },
        {
          kind: "banned-call",
          name: "no-eval",
          from: "src/**",
          callee: "eval",
          message: "Do not eval.",
        },
      ],
    });
    expect(r.rules).toEqual([
      {
        kind: "banned-import",
        name: "no-lodash",
        from_glob: "*",
        source_glob: "lodash*",
        message: null,
      },
      {
        kind: "banned-call",
        name: "no-eval",
        from_glob: "src/**",
        callee_glob: "eval",
        message: "Do not eval.",
      },
    ]);
  });

  it("rejects rules with an unknown kind", () => {
    expect(() =>
      parseCodemapUserConfig({
        rules: [
          {
            kind: "banned-file",
            name: "x",
            source: "a",
          } as unknown as NonNullable<CodemapUserConfig["rules"]>[number],
        ],
      }),
    ).toThrow(/kind/);
  });

  it("rejects a banned-import rule without a source", () => {
    expect(() =>
      parseCodemapUserConfig({
        rules: [
          {
            kind: "banned-import",
            name: "x",
          } as unknown as NonNullable<CodemapUserConfig["rules"]>[number],
        ],
      }),
    ).toThrow(/source/);
  });

  it("rejects unknown keys on a rule", () => {
    expect(() =>
      parseCodemapUserConfig({
        rules: [
          {
            kind: "banned-call",
            name: "x",
            callee: "eval",
            extra: true,
          } as unknown as NonNullable<CodemapUserConfig["rules"]>[number],
        ],
      }),
    ).toThrow(/Unrecognized key|extra/i);
  });

  it("rejects two rules of one kind sharing a name, naming the entry", () => {
    expect(() =>
      parseCodemapUserConfig({
        rules: [
          { kind: "banned-import", name: "no-lodash", source: "lodash" },
          { kind: "banned-import", name: "no-lodash", source: "lodash/fp" },
        ],
      }),
    ).toThrow(/rules\.1\.name: Duplicate banned-import rule name "no-lodash"/);
  });

  it("allows the same name in both kinds — each table is keyed separately", () => {
    const r = resolveCodemapConfig(dir, {
      rules: [
        { kind: "banned-import", name: "no-lodash", source: "lodash" },
        { kind: "banned-call", name: "no-lodash", callee: "lodash" },
      ],
    });
    expect(r.rules.map((rule) => rule.kind)).toEqual([
      "banned-import",
      "banned-call",
    ]);
  });
});

describe("loadUserConfig", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "codemap-load-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("loads <state-dir>/config.json", async () => {
    const stateDir = join(dir, ".codemap");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(stateDir, "config.json"),
      JSON.stringify({ include: ["**/*.ts"] }),
    );
    const cfg = await loadUserConfig(dir);
    expect(cfg?.include).toEqual(["**/*.ts"]);
  });

  it("loads explicit .json path via --config", async () => {
    const p = join(dir, "custom.json");
    writeFileSync(p, JSON.stringify({ databasePath: "data.db" }));
    const cfg = await loadUserConfig(dir, p);
    expect(cfg?.databasePath).toBe("data.db");
  });

  it.each([
    ["config.ts", "export default", "real"],
    ["config.ts", "export default", "link"],
    ["config.js", "module.exports =", "real"],
    ["config.js", "module.exports =", "link"],
  ])("runs a changed %s again (%s, %s folder)", async (name, start, folder) => {
    mkdirSync(join(dir, "real"));
    symlinkSync(join(dir, "real"), join(dir, "link"), "junction");
    const file = join(dir, folder, name);
    const load = (glob: string) => {
      writeFileSync(file, `${start} { entryFiles: ["${glob}"] };\n`);
      return loadUserConfig(dir, file);
    };
    expect(await load("jobs/**")).toEqual({ entryFiles: ["jobs/**"] });
    expect(await load("db/**")).toEqual({ entryFiles: ["db/**"] });
  });

  it("returns undefined when explicit json path is missing", async () => {
    const cfg = await loadUserConfig(dir, join(dir, "nope.json"));
    expect(cfg).toBeUndefined();
  });

  it("invalid JSON config throws at load", async () => {
    const stateDir = join(dir, ".codemap");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(stateDir, "config.json"),
      JSON.stringify({ include: [1, 2] }),
    );
    await expect(loadUserConfig(dir)).rejects.toThrow(/include/);
  });

  it("names the file when it isn't plain JSON", async () => {
    const file = join(dir, "own.json");
    writeFileSync(file, '\uFEFF{ "autoIndex": true }');
    expect(await loadUserConfig(dir, file)).toEqual({ autoIndex: true });
    writeFileSync(file, '{ "autoIndex": true } // no');
    await expect(loadUserConfig(dir, file)).rejects.toThrow(
      `Codemap config ${file} isn't plain JSON, where comments aren't allowed: `,
    );
  });

  it("invalid explicit .ts config throws at load", async () => {
    const p = join(dir, "bad.ts");
    writeFileSync(p, "export default { include: [1, 2] };\n");
    await expect(loadUserConfig(dir, p)).rejects.toThrow(/include/);
  });

  it("invalid state-dir config.ts throws at load", async () => {
    const stateDir = join(dir, ".codemap");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(stateDir, "config.ts"),
      "export default { extra: 1 };\n",
    );
    await expect(loadUserConfig(dir)).rejects.toThrow(/extra/);
  });

  it("config.ts without a default export throws at load", async () => {
    const stateDir = join(dir, ".codemap");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(stateDir, "config.ts"),
      "export const cfg = { include: ['**/*.ts'] };\n",
    );
    await expect(loadUserConfig(dir)).rejects.toThrow(/no default export/);
  });
});
