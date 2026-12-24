import { expect, it } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { gitSpawnEnv } from "../application/audit-worktree";
import { codemapUserConfigSchema } from "../config-schema";

const repo = resolve(import.meta.dir, "../..");
const page = readFileSync(
  join(repo, "apps/docs/content/guides/gates.mdx"),
  "utf8",
);
// The copyable configs are the source of truth: execute every JSON block.
const presets = Array.from(
  page.matchAll(/```json\n([\s\S]*?)\n```/g),
  (match) => codemapUserConfigSchema.parse(JSON.parse(match[1] ?? "")),
);

it("documents at least three copyable gate presets", () => {
  expect(presets.length).toBeGreaterThanOrEqual(3);
  expect(presets.every((preset) => preset.gates?.length === 1)).toBe(true);
});

it.each(presets)(
  "evaluates documented gate preset %# against isolated minimal fixture",
  (preset) => {
    const root = mkdtempSync(join(tmpdir(), "codemap-gate-preset-"));
    function command(argv: string[]) {
      // Inherited GIT_* (e.g. from a pre-commit hook) would point git at the caller's repo.
      const result = Bun.spawnSync(argv, { cwd: root, env: gitSpawnEnv() });
      expect(result.stderr.toString()).not.toContain("fatal:");
      expect(result.exitCode).toBe(0);
      return result.stdout.toString();
    }
    try {
      cpSync(join(repo, "fixtures/minimal"), root, { recursive: true });
      command(["git", "init"]);
      command(["git", "add", "."]);
      command([
        "git",
        "-c",
        "user.name=Gate test",
        "-c",
        "user.email=gate@example.test",
        "commit",
        "-m",
        "base",
      ]);
      const base = command(["git", "rev-parse", "HEAD"]).trim();
      const stateDir = join(root, ".codemap");
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(stateDir, "config.json"), JSON.stringify(preset));
      writeFileSync(
        join(root, "src/gate-review.ts"),
        "export function complex(value: number) {\n" +
          Array.from(
            { length: 10 },
            (_, index) => `if (value === ${index}) return ${index};`,
          ).join("\n") +
          "\nreturn -1;\n}\n",
      );
      const cli = [
        process.execPath,
        join(repo, "src/index.ts"),
        "--root",
        root,
      ];
      command([...cli, "--full"]);
      const result = JSON.parse(
        command([...cli, "gate", "--base", base, "--json"]),
      );
      expect(result.error).toBeUndefined();
      expect(result.gates).toHaveLength(1);
      expect(result.gates[0].name).toBe(preset.gates?.[0]?.name);
      expect(result.gates[0].count).toBe(result.gates[0].rows.length);
      if (preset.gates?.[0]?.scope === "changed") {
        expect(result.status).toBe("warn");
        expect(result.gates[0].count).toBeGreaterThan(0);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  30_000,
);
