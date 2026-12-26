import { describe, expect, it } from "bun:test";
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

import { STARTER_GATES } from "../application/starter-gates";
import { codemapUserConfigSchema } from "../config-schema";
import { gitSpawnEnv } from "../git-env";
import {
  commitProjectFiles,
  initGitRepository,
} from "../test-helpers/git-repo";
import { tempDirs } from "../test-helpers/temp-dirs";

const repo = resolve(import.meta.dir, "../..");
const page = readFileSync(
  join(repo, "apps/docs/content/guides/gates.mdx"),
  "utf8",
);
const starterConfig = JSON.stringify(
  { gates: STARTER_GATES.map(({ gate }) => gate) },
  null,
  2,
);
const blocks = Array.from(
  page.matchAll(/```json\n([\s\S]*?)\n```/g),
  (match) => match[1] ?? "",
);
const presets = blocks
  .filter((block) => block !== starterConfig)
  .map((block) => codemapUserConfigSchema.parse(JSON.parse(block)));
const makeDir = tempDirs();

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
      const stateDir = join(root, ".codemap");
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(stateDir, "config.json"), JSON.stringify(preset));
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

describe("the starter gates", () => {
  it("are in the guide as `--write` adds them", () => {
    expect(blocks).toContain(starterConfig);
  });

  it.each([
    "apps/docs/content/guides/gates.mdx",
    "apps/docs/content/guides/github-action.mdx",
    "templates/agent-content/skill/13-gates.md",
  ])("are the same in %s", (file) => {
    const listed = readFileSync(join(repo, file), "utf8")
      .split("\n")
      .filter((line) => /^- \*\*.+\*\* \(`/.test(line));
    expect(listed).toEqual(
      STARTER_GATES.map(
        ({ asks, gate }) =>
          `- **${gate.name}** (\`${gate.recipe}\`, \`${gate.level}\`): ${asks}`,
      ),
    );
  });

  it("find what a change adds, first as a try, then for real", () => {
    const root = makeDir("codemap-starter-gates-");
    const gate = (...args: string[]) => {
      const { stdout } = Bun.spawnSync(
        [process.execPath, join(repo, "src/index.ts"), "--root", root].concat(
          "gate",
          "--json",
          args,
        ),
        { env: gitSpawnEnv() },
      );
      return JSON.parse(stdout.toString());
    };
    initGitRepository(root);
    const start = commitProjectFiles(root, "start", {
      "src/old.ts": 'import "./old-b";\nexport const old = 1;\n',
      "src/old-b.ts": 'import "./old";\n',
      "src/a.ts": "export const a = 1;\n",
    });
    gate("--init", "--write");
    const base = commitProjectFiles(root, "gates");
    const nested = `${"if (n) { ".repeat(7)}${"} ".repeat(7)}`;
    commitProjectFiles(root, "worse", {
      "src/a.ts": `import "./b";\nexport function a(n: number) { ${nested} }\n`,
      "src/b.ts": 'import "./a";\n',
    });
    const counts = [2, 1];

    const tried = gate("--base", start).changes.gates;
    expect(tried).toEqual(
      STARTER_GATES.map(({ gate: { name } }, i) =>
        expect.objectContaining({
          name,
          after_merge: expect.objectContaining({ count: counts[i], max: 0 }),
        }),
      ),
    );

    const { status, gates } = gate("--base", base);
    expect(status).toBe("fail");
    expect(gates).toEqual(
      STARTER_GATES.map(({ gate: { name, level } }, i) =>
        expect.objectContaining({
          name,
          level,
          status: "fail",
          count: counts[i],
        }),
      ),
    );
  });
});
