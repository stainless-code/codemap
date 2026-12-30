import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PACKAGE, PLATFORMS, packageName, programFile } from "./platforms";
import type { Platform } from "./platforms";

const VERSION = "1.2.3";
const work = mkdtempSync(join(tmpdir(), "codemap-launcher-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const here = PLATFORMS.filter(
  ({ os, cpu }) => os === process.platform && cpu === process.arch,
);
const elsewhere = PLATFORMS.find(({ os }) => os !== process.platform)!;

let projects = 0;

/** A project with the main package and those of these platforms. */
function install(platforms: readonly Platform[], known = PLATFORMS) {
  const modules = join(work, String(projects++), "node_modules");
  const main = join(modules, PACKAGE);
  cpSync(join(import.meta.dirname, "codemap"), main, { recursive: true });
  writeFileSync(
    join(main, "package.json"),
    JSON.stringify({
      name: PACKAGE,
      version: VERSION,
      bugs: { url: "https://example.com/issues" },
      optionalDependencies: Object.fromEntries(
        known.map((platform) => [packageName(platform), VERSION]),
      ),
    }),
  );
  for (const platform of platforms) {
    const folder = join(modules, packageName(platform));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "package.json"), "{}");
    writeProgram(join(folder, programFile(platform)));
  }
  return join(main, "bin/codemap.js");
}

/** Node.js under the name of the program: it runs on every platform. */
function writeProgram(path: string) {
  if (process.platform === "win32") {
    copyFileSync(node, path);
  } else {
    writeFileSync(path, `#!/bin/sh\nexec "${node}" "$@"\n`);
    chmodSync(path, 0o755);
  }
}

const node = Bun.which("node")!;

function start(
  launcher: string,
  args: string[],
  { flags = [], stdin = "" }: { flags?: string[]; stdin?: string } = {},
) {
  const { exitCode, signalCode, stdout, stderr } = Bun.spawnSync(
    [node, ...flags, launcher, ...args],
    { stdin: Buffer.from(stdin) },
  );
  return {
    code: signalCode ?? exitCode,
    stdout: stdout.toString(),
    stderr: stderr.toString(),
  };
}

/** Older versions of Node.js, Bun and Windows can't replace themselves. */
const WAYS = {
  "in the place of Node.js": [],
  "beside Node.js": ["--import", "data:text/javascript,process.execve=null"],
};

/** The launcher does nothing for a moment after it has started the program. */
const SLOW_START = `data:text/javascript,${encodeURIComponent(`
import childProcess from "node:child_process";
const { spawn } = childProcess;
childProcess.spawn = (...args) => {
  const child = spawn(...args);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  return child;
};`)}`;

describe.each(Object.entries(WAYS))("%s", (_, flags) => {
  const launcher = install(here);

  test("arguments, input, output and the exit code reach the program", () => {
    const script =
      "process.stdin.on('data', (d) => process.stdout.write(d + JSON.stringify(process.argv.slice(1)))).on('end', () => process.exit(7))";
    const args = ["a b", '"', "$HOME", "%PATH%", "", "é😀"];
    const ran = start(launcher, ["-e", script, "--", ...args], {
      flags,
      stdin: "in:",
    });
    expect(ran).toEqual({
      code: 7,
      stdout: `in:${JSON.stringify(args)}`,
      stderr: "",
    });
  });

  test.if(process.platform !== "win32").each([
    ["a signal", []],
    ["a signal right after the start", ["--import", SLOW_START]],
  ])("%s ends the program", async (_, more) => {
    const script = "console.log(process.pid); setInterval(() => {}, 1000)";
    const child = Bun.spawn([node, ...flags, ...more, launcher, "-e", script], {
      stdout: "pipe",
    });
    const { value } = await child.stdout.getReader().read();
    const pid = Number(new TextDecoder().decode(value));
    child.kill("SIGTERM");
    await child.exited;
    expect(child.signalCode).toBe("SIGTERM");
    // It throws when there is no such program, and ends one that is left.
    expect(() => process.kill(pid, "SIGKILL")).toThrow();
  });
});

describe("without the program", () => {
  test("it was left out by the package manager", () => {
    const { code, stderr } = start(install([]), ["--version"]);
    expect(code).toBe(1);
    expect(stderr).toContain(`${packageName(here[0]!)}@${VERSION}`);
    expect(stderr).toContain("--omit=optional");
    // Bun and pnpm don't look for it again as long as these are there.
    expect(stderr).toContain("delete node_modules and the lockfile");
  });

  test.if(process.platform !== "win32").each(Object.entries(WAYS))(
    "it isn't allowed to run, %s",
    (_, flags) => {
      const launcher = install(here);
      const modules = join(launcher, "../../../..");
      const programs = here.map((platform) =>
        join(modules, packageName(platform), programFile(platform)),
      );
      for (const program of programs) chmodSync(program, 0o644);
      const { code, stderr } = start(launcher, ["--version"], { flags });
      expect(code).toBe(1);
      expect(stderr).toStartWith("codemap: ");
      expect(stderr).toContain("chmod +x");
    },
  );

  test("it was installed on another machine", () => {
    const { code, stderr } = start(install([elsewhere]), ["--version"]);
    expect(code).toBe(1);
    expect(stderr).toContain(
      `installed for ${packageName(elsewhere).slice(PACKAGE.length + 1)}, but this Node.js runs as ${process.platform}-${process.arch}`,
    );
  });

  test("there is none for this platform", () => {
    const { code, stderr } = start(install([], [elsewhere]), ["--version"]);
    expect(code).toBe(1);
    expect(stderr).toContain(
      `there is no program for ${process.platform}-${process.arch} yet`,
    );
    expect(stderr).toContain("https://example.com/issues");
  });
});

test("one list: names are unique, and archives are those of the contract", async () => {
  const contract = await Bun.file(
    join(import.meta.dirname, "../release/contract.json"),
  ).json();
  const names = PLATFORMS.map(packageName);
  expect(new Set(names).size).toBe(names.length);
  const archives = PLATFORMS.flatMap(({ archive }) => archive ?? []);
  expect(archives.toSorted()).toEqual(
    contract.archives
      .map(({ goos, goarch }: Record<string, string>) => `${goos}_${goarch}`)
      .toSorted(),
  );
});
