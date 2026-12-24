import { afterEach, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { processTreeBytes, startMemorySampler } from "./memory-sampler";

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
    group = spawn(process.execPath, ["-e", START_CHILD, HOLD], {
      stdio: ["ignore", "pipe", "inherit"],
      detached: true,
    });
    await once(group.stdout!, "data");

    const children = processTreeBytes(group.pid!)!;
    expect(children).toBeGreaterThan(150 * MB);
    expect(processTreeBytes(process.pid)!).toBeGreaterThan(children);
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

it.skipIf(process.platform === "win32")(
  "reads its own memory often and asks ps about children less often",
  async () => {
    tools = mkdtempSync(join(tmpdir(), "codemap-ps-"));
    const calls = join(tools, "calls");
    writeFileSync(
      join(tools, "ps"),
      `#!/bin/sh\necho x >> '${calls}'\necho $PPID 1 100\n`,
      { mode: 0o755 },
    );
    process.env.PATH = `${tools}:${path}`;
    const wait = (ms: number) =>
      new Promise((resolve) => setTimeout(resolve, ms));

    const started = performance.now();
    const sampler = startMemorySampler(2, 0);
    while (!existsSync(calls)) await wait(20);
    await wait(200);
    sampler.use(1);
    await wait(1000);
    sampler.stop();
    const asked = readFileSync(calls, "utf8").trim().split("\n").length;

    expect(sampler.peak(1)).toBeGreaterThan(10 * MB);
    expect(asked).toBeLessThanOrEqual((performance.now() - started) / 500 + 2);
  },
  10_000,
);

it("a slot starts with the last sample before it", () => {
  const sampler = startMemorySampler(2, 0);
  try {
    sampler.use(1);
    expect(sampler.peak(1)).toBeGreaterThan(0);
  } finally {
    sampler.stop();
  }
});
