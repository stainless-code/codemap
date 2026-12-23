import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..", "..");
const distEntry = join(repoRoot, "dist", "index.mjs");
const runtimes: [name: string, command: string[]][] = [
  ["bun source", [process.execPath, join(repoRoot, "src", "index.ts")]],
  ...(existsSync(distEntry)
    ? [["node dist", ["node", distEntry]] as [string, string[]]]
    : []),
];
const roots: string[] = [];
const started: Bun.Subprocess[] = [];

afterAll(() => {
  for (const proc of started) proc.kill("SIGKILL");
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

type Files = Record<string, string>;

const crashes: Files = {
  "minify.css":
    ".x{grid-template-rows:1px;grid-template-columns:2px;grid-template-areas:}",
  "nesting.css": "@media x{\n".repeat(20_000) + "}".repeat(20_000),
};
const crashRows = Object.keys(crashes).map((file_path) => ({
  file_path,
  message: "parser threw: the CSS parser crashed on this file",
}));
/** The parser compares each block with all earlier ones: 30,000 take minutes. */
const mediaBlocks = (count: number) =>
  "@media (width>1px){a{b:c}}\n".repeat(count);
const errorsSql = "SELECT file_path, message FROM parse_errors ORDER BY 1";

function fillers(count: number, content = (i: number) => `.f${i} {}\n`): Files {
  return Object.fromEntries(
    Array.from({ length: count }, (_, i) => [`f${i}.css`, content(i)]),
  );
}

function write(root: string, files: Files): void {
  for (const [path, content] of Object.entries(files)) {
    writeFileSync(join(root, path), content);
  }
}

function project(files: Files): string {
  const root = mkdtempSync(join(tmpdir(), "codemap-css-crash-"));
  roots.push(root);
  write(root, {
    "good.css": ".good { --size: 1px; }\n",
    "b.ts": "export const x = 1;\n",
    ...files,
  });
  return root;
}

async function waitFor<T>(find: () => T | undefined | false): Promise<T> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const found = find();
    if (found) return found;
    if (Date.now() > deadline) throw new Error("waited too long");
    await Bun.sleep(20);
  }
}

function isGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

describe.each(runtimes)(
  "a stylesheet that stops the CSS parser (%s)",
  (_name, command) => {
    function start(root: string, args: string[], env: Files = {}) {
      const proc = Bun.spawn([...command, "--root", root, ...args], {
        cwd: root,
        env: { ...process.env, ...env },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      started.push(proc);
      return proc;
    }
    async function codemap(root: string, args: string[], env: Files = {}) {
      const proc = start(root, args, env);
      const [out, err, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { exitCode, out, err };
    }
    async function query(root: string, sql: string): Promise<unknown> {
      return JSON.parse((await codemap(root, ["query", "--json", sql])).out);
    }
    function cssProcess(parent: Bun.Subprocess): Promise<number> {
      return waitFor(() => {
        const args = [
          "pgrep",
          "-P",
          `${parent.pid}`,
          "-f",
          "parse-worker-node",
        ];
        return Number(Bun.spawnSync(args).stdout.toString().split("\n")[0]);
      });
    }

    it.each([
      ["one batch", 0],
      ["several batches", 300],
    ])(
      "is reported while the rest of %s is indexed",
      async (_size, count) => {
        const root = project({ ...crashes, ...fillers(count) });
        const run = await codemap(root, ["--full"]);
        expect(run.exitCode).toBe(0);
        expect(run.err).not.toContain("panicked");
        for (const path of Object.keys(crashes)) {
          expect(run.err).toContain(`Parse error in ${path}`);
        }
        expect(await query(root, errorsSql)).toEqual(crashRows);
        expect(
          await query(
            root,
            "SELECT (SELECT COUNT(*) FROM files) AS files, (SELECT COUNT(*) FROM css_classes) AS classes, (SELECT COUNT(*) FROM symbols) AS symbols",
          ),
        ).toEqual([{ files: count + 4, classes: count + 1, symbols: 1 }]);
      },
      60_000,
    );

    it("is not parsed again until it changes", async () => {
      const root = project(crashes);
      await codemap(root, ["--full"]);
      const again = await codemap(root, []);
      expect(again.exitCode).toBe(0);
      expect(again.err).not.toContain("Parse error");

      for (const path of Object.keys(crashes)) {
        write(root, { [path]: ".fixed {}\n" });
      }
      expect((await codemap(root, [])).exitCode).toBe(0);
      expect(await query(root, errorsSql)).toEqual([]);
    }, 60_000);

    it("is reported by a --files run", async () => {
      const root = project({});
      await codemap(root, ["--full"]);
      write(root, crashes);
      const files = Object.keys(crashes);
      expect((await codemap(root, ["--files", ...files])).exitCode).toBe(0);
      expect(await query(root, errorsSql)).toEqual(crashRows);
    }, 60_000);

    it("does not stop a running server", async () => {
      const root = project({});
      const port = 20_000 + Math.floor(Math.random() * 20_000);
      const server = start(root, ["serve", "--port", `${port}`, "--no-watch"]);
      const ask = async (sql: string): Promise<unknown> =>
        (
          await fetch(`http://127.0.0.1:${port}/tool/query`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ sql }),
          })
        ).json();
      const reader = server.stderr.getReader();
      let log = "";
      while (!log.includes("listening on")) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`server stopped: ${log}`);
        log += new TextDecoder().decode(value);
      }

      expect(await ask(errorsSql)).toEqual([]);
      write(root, crashes);
      expect(await ask(errorsSql)).toEqual(crashRows);
      write(root, { "later.css": ".later {}\n" });
      expect(
        await ask("SELECT name FROM css_classes WHERE name = 'later'"),
      ).toEqual([{ name: "later" }]);
      expect(server.exitCode).toBeNull();
    }, 60_000);

    describe.skipIf(process.platform === "win32")("child process", () => {
      it("is stopped at the time limit, and the rest is indexed", async () => {
        const root = project({
          "a-slow.css": mediaBlocks(30_000),
          ...fillers(20),
        });
        const run = start(root, ["--full"], {
          CODEMAP_PARSE_TIMEOUT_MS: "3000",
        });
        const child = await cssProcess(run);
        expect(await run.exited).toBe(0);
        await waitFor(() => isGone(child));
        expect(await query(root, errorsSql)).toEqual([
          {
            file_path: "a-slow.css",
            message: "parser threw: parse timed out after 3000ms",
          },
        ]);
        expect(
          await query(root, "SELECT COUNT(*) AS n FROM css_classes"),
        ).toEqual([{ n: 21 }]);
      }, 60_000);

      it("ends with codemap on SIGTERM, even inside the parser", async () => {
        const root = project({ "a-slow.css": mediaBlocks(30_000) });
        const run = start(root, ["--full"]);
        const child = await cssProcess(run);
        await Bun.sleep(500);
        run.kill("SIGTERM");
        await run.exited;
        expect(run.signalCode).toBe("SIGTERM");
        await waitFor(() => isGone(child));
      }, 60_000);

      it("ends after the current file when codemap is killed", async () => {
        const root = project(fillers(200, () => mediaBlocks(3_000)));
        const run = start(root, ["--full"]);
        const child = await cssProcess(run);
        await Bun.sleep(500);
        run.kill("SIGKILL");
        await run.exited;
        await waitFor(() => isGone(child));
      }, 60_000);
    });
  },
);
