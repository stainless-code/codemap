import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

const CLI = join(import.meta.dir, "../index.ts");

let folder: string;
let root: string;

const write = (path: string, text: string) =>
  writeFileSync(join(root, path), text);

const caller = (name: string) =>
  `import { target } from "./target";\nexport function ${name}() {\n  return target();\n}\n`;

function git(...args: string[]): void {
  const run = spawnSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { cwd: root, encoding: "utf8" },
  );
  if (run.status !== 0) throw new Error(run.stderr);
}

function codemap(stateDir: string, ...args: string[]) {
  const run = spawnSync(
    process.execPath,
    [CLI, "--root", root, "--state-dir", stateDir, ...args],
    { cwd: root, encoding: "utf8" },
  );
  return { stdout: run.stdout, stderr: run.stderr, status: run.status };
}

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), "codemap-fresh-")));
  root = join(folder, "project");
  mkdirSync(join(root, "src"), { recursive: true });
  write("src/target.ts", "export function target() {\n  return 1;\n}\n");
  write("src/edited.ts", caller("edited"));
  write("src/removed.ts", caller("removed"));
  write("src/moved.ts", caller("moved"));
  git("init", "-q");
  git("add", ".");
  git("commit", "-q", "-m", "first");
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

function changeFiles(): void {
  write(
    "src/edited.ts",
    `// moved down\n${caller("edited")}${caller("fresh")}`,
  );
  write("src/added.ts", caller("added"));
  rmSync(join(root, "src/removed.ts"));
  renameSync(join(root, "src/moved.ts"), join(root, "src/elsewhere.ts"));
}

const LOOKUPS = [
  ["show", "fresh", "--json"],
  ["show", "edited", "--json"],
  ["show", "added", "--json"],
  ["show", "removed", "--json"],
  ["show", "moved", "--json"],
  ["show", "--query", "path:src/", "--json"],
  ["snippet", "edited", "--json"],
  ["snippet", "removed", "--json"],
  ["impact", "target", "--direction", "up", "--json"],
  ["impact", "src/target.ts", "--direction", "up", "--json"],
  ["trace", "--from", "fresh", "--to", "target"],
  ["explore", "target"],
  ["node", "target", "--include-snippets"],
  ["file", "src/edited.ts"],
  ["file", "src/removed.ts"],
  ["symbols", "fresh"],
];

const withoutTimes = (text: string) =>
  text.replaceAll(/"(indexed_at|last_modified)": ?("[^"]*"|\d+)/g, '"$1": 0');

describe("lookups after files changed", () => {
  it("answer on the command line like after a full index", () => {
    const old = join(folder, "old");
    codemap(old, "--full");
    changeFiles();
    const full = join(folder, "full");
    codemap(full, "--full");
    for (const [i, args] of LOOKUPS.entries()) {
      const state = join(folder, `state-${i}`);
      cpSync(old, state, { recursive: true });

      const { stdout, status } = codemap(state, ...args);

      const expected = codemap(full, ...args);
      expect({ args, status, answer: withoutTimes(stdout) }).toEqual({
        args,
        status: expected.status,
        answer: withoutTimes(expected.stdout),
      });
    }
  }, 120_000);

  it("count the changed files in `context`", () => {
    const state = join(folder, "state");
    codemap(state, "--full");
    write("src/added.ts", caller("added"));

    const { stdout } = codemap(state, "context");

    const context = JSON.parse(stdout);
    expect(context.project.file_count).toBe(5);
    expect(context.index_freshness.warning).toBeNull();
  }, 60_000);

  it("say that the index is outdated when automatic indexing is off", () => {
    const state = join(folder, "state");
    codemap(state, "--full");
    writeFileSync(join(state, "config.json"), '{ "autoIndex": false }');
    const before = codemap(state, "show", "edited", "--json");
    expect(before.stderr).not.toContain("codemap` to refresh");
    changeFiles();

    for (const args of LOOKUPS) {
      const { stderr } = codemap(state, ...args);
      expect({ args, stderr }).toEqual({
        args,
        stderr: expect.stringMatching(/unindexed change/),
      });
    }
    const old = codemap(state, "show", "edited", "--json");
    expect(old.stdout).toBe(before.stdout);
  }, 120_000);

  it("query without auto-index names the commit the index is behind", () => {
    const stateDir = join(folder, "state-head");
    const head = () =>
      spawnSync("git", ["rev-parse", "HEAD"], {
        cwd: root,
        encoding: "utf8",
      }).stdout.trim();
    const builtAt = head();
    expect(codemap(stateDir, "--full").status).toBe(0);

    write("src/edited.ts", caller("editedAgain"));
    git("add", ".");
    git("commit", "-q", "-m", "second");
    const nowHead = head();

    const { stdout, stderr, status } = codemap(
      stateDir,
      "query",
      "--json",
      "--no-auto-index",
      "SELECT name FROM symbols WHERE name = 'editedAgain'",
    );
    expect(status).toBe(0);
    expect(JSON.parse(stdout)).toEqual([]);
    expect(stderr).toBe(
      `Index was built at ${builtAt.slice(0, 7)} but HEAD is ${nowHead.slice(0, 7)}; run \`codemap\` to catch up.\n`,
    );
  }, 120_000);

  it("a folder include finds new files by index, --files and watcher", async () => {
    mkdirSync(join(root, ".codemap"), { recursive: true });
    writeFileSync(
      join(root, ".codemap", "config.json"),
      JSON.stringify({ include: ["src"] }),
    );
    const stateDir = join(folder, "state-include");
    const names = () =>
      (
        JSON.parse(
          codemap(
            stateDir,
            "query",
            "--json",
            "--no-auto-index",
            "SELECT name FROM symbols ORDER BY name",
          ).stdout,
        ) as { name: string }[]
      ).map((row) => row.name);
    expect(codemap(stateDir, "--full").status).toBe(0);
    expect(names()).toContain("target");

    write("src/new.ts", "export function brandNew() {}\n");
    expect(codemap(stateDir).status).toBe(0);
    expect(names()).toContain("brandNew");

    write("src/viaFiles.ts", "export function viaFiles() {}\n");
    expect(codemap(stateDir, "--files", "src/viaFiles.ts").status).toBe(0);
    expect(names()).toContain("viaFiles");

    const watch = spawn(
      process.execPath,
      [
        CLI,
        "--root",
        root,
        "--state-dir",
        stateDir,
        "watch",
        "--debounce",
        "100",
      ],
      { cwd: root, stdio: "ignore" },
    );
    try {
      write("src/watched.ts", "export function watchedNew() {}\n");
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && !names().includes("watchedNew")) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect(names()).toContain("watchedNew");
    } finally {
      watch.kill();
    }
  }, 120_000);

  it("name `codemap --full` without an index when automatic indexing is off", () => {
    const state = join(folder, "state");
    mkdirSync(state);
    writeFileSync(join(state, "config.json"), '{ "autoIndex": false }');

    for (const args of [
      ...LOOKUPS,
      ["context"],
      ["validate"],
      ["query", "--json", "SELECT name FROM symbols"],
      ["query", "--recipe", "fan-in"],
      ["query", "--json", "--no-auto-index", "SELECT 1"],
    ]) {
      const { stdout, stderr, status } = codemap(state, ...args);
      expect({ args, status, output: stdout + stderr }).toEqual({
        args,
        status: 1,
        output: expect.stringContaining(
          "There is no index. Run `codemap --full`.",
        ),
      });
      expect(existsSync(join(state, "index.db"))).toBe(false);
    }
  }, 120_000);

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "say what to do when codemap can't write to its folder",
    () => {
      const state = join(folder, "state");
      codemap(state, "--full");
      const empty = join(folder, "empty");
      mkdirSync(empty);
      for (const dir of [state, empty]) chmodSync(dir, 0o500);
      try {
        for (const stateDir of [state, join(empty, "state")]) {
          for (const args of LOOKUPS) {
            const { stdout, stderr, status } = codemap(stateDir, ...args);
            expect({ args, status, output: stdout + stderr }).toEqual({
              args,
              status: 1,
              output: expect.stringMatching(
                /can't write to .*state\. Make this folder writable, or choose another one with `--state-dir <folder>`/,
              ),
            });
          }
        }
      } finally {
        for (const dir of [state, empty]) chmodSync(dir, 0o700);
      }
    },
    120_000,
  );

  it("says a missing project folder does not exist, for query and bare codemap", () => {
    const missing = join(folder, "nope");
    const inJson = JSON.stringify(missing).slice(1, -1);
    for (const [args, path] of [
      [[], missing],
      [["query", "--json", "SELECT 1"], inJson],
    ] as const) {
      const run = spawnSync(
        process.execPath,
        [CLI, "--root", missing, ...args],
        { cwd: folder, encoding: "utf8" },
      );
      expect({
        args,
        status: run.status,
        output: run.stdout + run.stderr,
      }).toEqual({
        args,
        status: 1,
        output: expect.stringContaining(
          `project folder ${path} does not exist`,
        ),
      });
      expect(run.stdout + run.stderr).not.toContain("can't write to");
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "bare codemap prints the read-only sentence without a stack trace",
    () => {
      const state = join(root, "state");
      chmodSync(root, 0o500);
      try {
        const { stdout, stderr, status } = codemap(state);
        expect(status).toBe(1);
        expect(stderr).toContain("can't write to");
        expect(stderr).not.toContain("writeToStateDir");
        expect(stdout).not.toContain("codeframe");
      } finally {
        chmodSync(root, 0o700);
      }
    },
    120_000,
  );
});

const TOOLS: [string, (name: string) => object][] = [
  ["show", (name) => ({ name })],
  ["snippet", (name) => ({ name })],
  ["impact", () => ({ target: "target", direction: "up" })],
  ["trace", (name) => ({ from: name, to: "target" })],
  ["explore", () => ({ names: ["target"] })],
  ["node", () => ({ name: "target" })],
];

async function askAfterEdits(
  ask: (tool: string, args: object) => Promise<string>,
  read: (uri: string) => Promise<string>,
  afterEdit = async () => {},
): Promise<void> {
  let count = 0;
  const edit = async () => {
    const name = `fresh${count++}`;
    appendFileSync(join(root, "src/edited.ts"), caller(name));
    await afterEdit();
    return name;
  };
  for (const [tool, args] of TOOLS) {
    const name = await edit();
    expect({ tool, answer: await ask(tool, args(name)) }).toEqual({
      tool,
      answer: expect.stringContaining(name),
    });
  }
  let name = await edit();
  expect(await read(`codemap://symbols/${name}`)).toContain(name);
  name = await edit();
  const file = encodeURIComponent("src/edited.ts");
  expect(await read(`codemap://files/${file}`)).toContain(name);
}

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, "close");
  return port;
}

async function withMcp(
  flags: string[],
  use: (client: Client) => Promise<void>,
): Promise<void> {
  const state = join(folder, "state");
  codemap(state, "--full");
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [CLI, "--root", root, "--state-dir", state, "mcp", ...flags],
      cwd: root,
      stderr: "ignore",
    }),
  );
  try {
    await use(client);
  } finally {
    await client.close();
  }
}

const callTool = async (client: Client, name: string, args: object) => {
  const { content } = await client.callTool({
    name,
    arguments: args as Record<string, unknown>,
  });
  return (content as { text: string }[])[0]!.text;
};

const askMcp = (client: Client, afterEdit?: () => Promise<void>) =>
  askAfterEdits(
    (tool, args) => callTool(client, tool, args),
    async (uri) => {
      const { contents } = await client.readResource({ uri });
      return (contents[0] as { text: string }).text;
    },
    afterEdit,
  );

describe("lookups in a server after an edit", () => {
  it("answer over MCP without a watcher", async () => {
    await withMcp(["--no-watch"], (client) => askMcp(client));
  }, 60_000);

  it("answer over MCP with a watcher, before it wrote the change", async () => {
    await withMcp([], async (client) => {
      await callTool(client, "show", { name: "target" });
      const systemReports = () => Bun.sleep(60);
      await askMcp(client, systemReports);
    });
  }, 60_000);

  it("answer over HTTP without a watcher", async () => {
    const state = join(folder, "state");
    codemap(state, "--full");
    const server = spawn(
      process.execPath,
      [
        CLI,
        "--root",
        root,
        "--state-dir",
        state,
        "serve",
        "--port",
        String(await freePort()),
        "--no-watch",
      ],
      { cwd: root, stdio: ["ignore", "ignore", "pipe"] },
    );
    try {
      const url = await new Promise<string>((resolve, reject) => {
        let text = "";
        server.stderr.on("data", (chunk: Buffer) => {
          text += chunk.toString();
          const found = /http:\/\/[\d.]+:\d+/.exec(text);
          if (found) resolve(found[0]);
        });
        server.once("exit", () => reject(new Error(text)));
      });
      await askAfterEdits(
        async (tool, args) => {
          const reply = await fetch(`${url}/tool/${tool}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(args),
          });
          return reply.text();
        },
        async (uri) =>
          (await fetch(`${url}/resources/${encodeURIComponent(uri)}`)).text(),
      );
    } finally {
      server.kill("SIGKILL");
    }
  }, 60_000);

  it("say that the index is outdated when automatic indexing is off", async () => {
    mkdirSync(join(folder, "state"));
    writeFileSync(join(folder, "state/config.json"), '{ "autoIndex": false }');
    await withMcp(["--no-watch"], async (client) => {
      changeFiles();
      for (const [tool, args] of TOOLS) {
        const answer = JSON.parse(await callTool(client, tool, args("edited")));
        expect({ tool, warning: answer.index_freshness.warning }).toEqual({
          tool,
          warning: expect.stringMatching(/unindexed change/),
        });
      }
      const { contents } = await client.readResource({
        uri: "codemap://symbols/edited",
      });
      expect((contents[0] as { text: string }).text).toMatch(
        /unindexed change/,
      );
    });
  }, 60_000);
});

describe("`show` and `snippet` by exact name without an index", () => {
  it.each([
    "show edited",
    "show target --kind function",
    "show target --in src/edited.ts",
    "show missing",
    "snippet edited",
    "snippet missing",
  ])(
    "read only the files they need: %s",
    (command) => {
      const args = command.split(" ");
      for (let i = 0; i < 40; i++) {
        write(`src/other-${i}.ts`, `export const other${i} = 1;\n`);
      }
      const full = join(folder, "full");
      codemap(full, "--full");

      const first = codemap(join(folder, "state"), ...args, "--json");

      const expected = codemap(full, ...args, "--json");
      expect(first.stdout).toBe(expected.stdout);
      expect(first.status).toBe(expected.status);
      expect(first.stderr).toContain("Auto-indexed (scoped)");
    },
    60_000,
  );

  it("build the whole index for a query", () => {
    const state = join(folder, "state");
    const { stdout, stderr } = codemap(
      state,
      "show",
      "--query",
      "name:edited",
      "--json",
    );
    expect(stdout).toContain("src/edited.ts");
    expect(stderr).toContain("Auto-indexed (full)");
    expect(readFileSync(join(state, "index.db")).length).toBeGreaterThan(0);
  }, 60_000);
});
