import { afterEach, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";

import { processTreeBytes } from "./memory-sampler";

const MB = 1024 * 1024;
const HOLD = `const held = Buffer.alloc(150 * ${MB}, 1);
console.log("ready");
setInterval(() => held[0], 1000);`;

let parent: ChildProcess | undefined;

afterEach(() => {
  parent?.kill("SIGKILL");
});

it.skipIf(process.platform === "win32")(
  "adds the memory of child processes and their children",
  async () => {
    const grandparent = `
const { spawn } = require("node:child_process");
const child = spawn(process.execPath, ["-e", process.argv.at(-1)], { stdio: "inherit" });
process.on("SIGTERM", () => { child.kill("SIGKILL"); process.exit(); });
setInterval(() => {}, 1000);`;
    parent = spawn(process.execPath, ["-e", grandparent, HOLD], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    const before = processTreeBytes(process.pid)!;
    await once(parent.stdout!, "data");

    const whole = processTreeBytes(process.pid)!;
    expect(processTreeBytes(parent.pid!)).toBeGreaterThan(150 * MB);
    expect(whole - before).toBeGreaterThan(100 * MB);

    const closed = once(parent, "exit");
    parent.kill("SIGTERM");
    await closed;
    expect(processTreeBytes(parent.pid!)).toBeUndefined();
  },
  30_000,
);
