import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("incremental indexing and JSON queries share a WAL database", async () => {
  const root = mkdtempSync(join(tmpdir(), "codemap-contention-"));
  const source = join(root, "a.ts");
  const startCli = (args: string[]) =>
    Bun.spawn(
      [process.execPath, join(import.meta.dir, "../index.ts"), ...args],
      {
        env: {
          ...process.env,
          CODEMAP_ROOT: root,
          NODE_DEBUG: "codemap-sqlite",
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 5_000,
      },
    );

  async function runCli(
    args: string[],
    onStderr?: (output: string) => void,
  ): Promise<string> {
    const child = startCli(args);
    const stderr = (async () => {
      let output = "";
      for await (const chunk of child.stderr.pipeThrough(
        new TextDecoderStream(),
      )) {
        output += chunk;
        onStderr?.(output);
      }
      return output;
    })();
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      stderr,
    ]);
    expect(code, out + err).toBe(0);
    return out;
  }

  try {
    writeFileSync(source, "export const initial = 0;\n");
    await runCli(["--full"]);

    // Keep a competing writer active until the indexer reports its first retry.
    using lock = new Database(join(root, ".codemap/index.db"));
    lock.run("BEGIN IMMEDIATE");
    let observedRetry = false;

    const results = await Promise.allSettled([
      (async () => {
        for (let i = 0; i < 6; i++) {
          writeFileSync(source, `export const value${i} = ${i};\n`);
          await runCli(["--files", "a.ts"], (stderr) => {
            if (!observedRetry && stderr.includes("SQLITE_BUSY retry 1/")) {
              observedRetry = true;
              lock.run("ROLLBACK");
            }
          });
        }
        expect(observedRetry).toBe(true);
      })(),
      (async () => {
        for (let i = 0; i < 6; i++) {
          const rows = await runCli([
            "query",
            "--no-auto-index",
            "--json",
            "SELECT path FROM files",
          ]);
          expect(JSON.parse(rows)).toEqual([{ path: "a.ts" }]);
        }
      })(),
    ]);
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
    const rows = await runCli([
      "query",
      "--json",
      "SELECT name FROM symbols WHERE name = 'value5'",
    ]);
    expect(JSON.parse(rows)).toEqual([{ name: "value5" }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 12_000);
