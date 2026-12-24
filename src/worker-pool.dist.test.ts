/**
 * Node + dist regression for orphaned parse timers on `--full`.
 * Binary-level dist smoke also lives in `.github/workflows/ci.yml`.
 */

import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { globSync } from "./glob-sync";

const repoRoot = join(import.meta.dir, "..");
const minimalRoot = join(repoRoot, "fixtures", "minimal");
const distEntry = join(repoRoot, "dist", "index.mjs");
/** Mirrors `INLINE_PARSE_MAX` in `worker-pool.ts`. */
const WORKER_POOL_INLINE_PARSE_MAX = 12;

async function expectSubprocessExits(
  spawn: () => ReturnType<typeof Bun.spawn>,
): Promise<void> {
  const proc = spawn();
  const hangMs = 6_000;
  const exitOrHang = await Promise.race([
    proc.exited.then((code) => ({ kind: "exit" as const, code })),
    Bun.sleep(hangMs).then(async () => {
      proc.kill();
      await proc.exited;
      return { kind: "hang" as const };
    }),
  ]);

  expect(exitOrHang.kind).toBe("exit");
  if (exitOrHang.kind === "exit") {
    expect(exitOrHang.code).toBe(0);
  }
}

describe("node dist --full exit delay", () => {
  test.skipIf(!existsSync(distEntry))(
    "subprocess exits promptly after node dist --full (no orphaned timers)",
    async () => {
      const files = globSync(["**/*.ts", "**/*.tsx", "**/*.css"], minimalRoot);
      expect(files.length).toBeGreaterThan(WORKER_POOL_INLINE_PARSE_MAX);

      const stateDir = mkdtempSync(join(tmpdir(), "codemap-dist-full-"));
      try {
        await expectSubprocessExits(() =>
          Bun.spawn(["node", distEntry, "--full"], {
            cwd: repoRoot,
            env: {
              ...process.env,
              CODEMAP_ROOT: minimalRoot,
              CODEMAP_STATE_DIR: stateDir,
              // Prevent git from walking above the fixture (parent monorepo history).
              GIT_CEILING_DIRECTORIES: minimalRoot,
            },
            stdout: "ignore",
            stderr: "pipe",
          }),
        );
      } finally {
        rmSync(stateDir, { recursive: true, force: true });
      }
    },
    8_000,
  );
});

describe("a write that fails while the workers parse ahead", () => {
  const source = join(import.meta.dir, "index.ts");
  const commands = [
    {
      runtime: "node",
      command: ["node", distEntry],
      isThere: existsSync(distEntry),
    },
    { runtime: "bun", command: [process.execPath, source], isThere: true },
  ];
  for (const { runtime, command, isThere } of commands) {
    // Windows has no limit for the size of a file.
    test.skipIf(!isThere || process.platform === "win32")(
      `ends ${runtime} with the error of the write`,
      async () => {
        const root = mkdtempSync(join(tmpdir(), "codemap-write-fails-"));
        try {
          mkdirSync(join(root, "src"));
          for (let file = 0; file < 600; file++) {
            const lines = Array.from(
              { length: 120 },
              (_, i) =>
                `export function f${file}_${i}(a: number) { return g${i}(a) + a; }`,
            );
            writeFileSync(join(root, `src/f${file}.ts`), lines.join("\n"));
          }
          const proc = Bun.spawn(
            [
              "/bin/sh",
              "-c",
              'ulimit -f 8000; exec "$0" "$@"',
              ...command,
              "--root",
              root,
              "--full",
            ],
            { stdout: "ignore", stderr: "pipe", timeout: 20_000 },
          );
          const stderr = await new Response(proc.stderr).text();
          expect(await proc.exited).toBe(1);
          expect(stderr).toContain("disk I/O error");
          expect(stderr).not.toContain("workers were stopped");
          expect(stderr).not.toMatch(/unhandled/i);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
      30_000,
    );
  }
});
