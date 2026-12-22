import { afterEach, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { processTreeBytes } from "./memory-sampler";

const MB = 1024 * 1024;
const HOLD = `const held = Buffer.alloc(150 * ${MB}, 1);
console.log("ready");
setInterval(() => held[0], 1000);`;
const START_CHILD = `
require("node:child_process").spawn(process.execPath, ["-e", process.argv.at(-1)], { stdio: "inherit" });
setInterval(() => {}, 1000);`;

const hasUsablePs = processTreeBytes(process.pid) !== undefined;
const path = process.env.PATH;
let group: ChildProcess | undefined;
let tools: string | undefined;

afterEach(() => {
  if (group?.pid !== undefined) process.kill(-group.pid, "SIGKILL");
  group = undefined;
  process.env.PATH = path;
  if (tools !== undefined) rmSync(tools, { recursive: true, force: true });
  tools = undefined;
});

it.skipIf(!hasUsablePs)(
  "adds the memory of child processes and their children",
  async () => {
    const before = processTreeBytes(process.pid)!;
    group = spawn(process.execPath, ["-e", START_CHILD, HOLD], {
      stdio: ["ignore", "pipe", "inherit"],
      detached: true,
    });
    await once(group.stdout!, "data");

    expect(processTreeBytes(group.pid!)).toBeGreaterThan(150 * MB);
    expect(processTreeBytes(process.pid)! - before).toBeGreaterThan(100 * MB);
  },
  30_000,
);

it.skipIf(process.platform === "win32").each([
  ["fails", "exit 1"],
  ["prints something else", "echo $PPID 1 12M"],
  ["hangs", "exec sleep 20"],
])(
  "has no value when ps %s",
  (_, script) => {
    tools = mkdtempSync(join(tmpdir(), "codemap-ps-"));
    writeFileSync(join(tools, "ps"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    process.env.PATH = `${tools}:${path}`;

    expect(processTreeBytes(process.pid)).toBeUndefined();
  },
  10_000,
);
