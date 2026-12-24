import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  buildCodemapMcpSpawn,
  formatCodemapExec,
  normalizeSpawnCommand,
  resolveCodemapCliInvocation,
  SAFE_CODEMAP_VERSION_RE,
} from "./codemap-invocation";

const INSTALLED = {
  "node_modules/@stainless-code/codemap/package.json": "{}",
};

let workRoot: string;
const originalStateDirEnv = process.env.CODEMAP_STATE_DIR;

beforeAll(() => {
  delete process.env.CODEMAP_STATE_DIR;
  workRoot = join(tmpdir(), `codemap-invocation-test-${process.pid}`);
  rmSync(workRoot, { recursive: true, force: true });
  mkdirSync(workRoot, { recursive: true });
});

afterAll(() => {
  if (originalStateDirEnv === undefined) delete process.env.CODEMAP_STATE_DIR;
  else process.env.CODEMAP_STATE_DIR = originalStateDirEnv;
  rmSync(workRoot, { recursive: true, force: true });
});

function makeFixture(name: string, files: Record<string, string>): string {
  const dir = join(workRoot, name);
  for (const [path, contents] of Object.entries(files)) {
    const filePath = join(dir, path);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, contents);
  }
  return dir;
}

describe("normalizeSpawnCommand", () => {
  it("rewrites bun x to bunx", () => {
    expect(normalizeSpawnCommand("bun", ["x", "codemap"])).toEqual({
      command: "bunx",
      args: ["codemap"],
    });
  });

  it("passes through other commands", () => {
    expect(normalizeSpawnCommand("pnpm", ["exec", "codemap"])).toEqual({
      command: "pnpm",
      args: ["exec", "codemap"],
    });
  });
});

describe("resolveCodemapCliInvocation", () => {
  it("uses execute-local when codemap is a project dependency", async () => {
    const dir = makeFixture("pnpm-local", {
      "package.json": JSON.stringify({
        devDependencies: { "@stainless-code/codemap": "^1.0.0" },
      }),
      ...INSTALLED,
      "pnpm-lock.yaml": "lockfileVersion: 9\n",
    });
    const resolved = await resolveCodemapCliInvocation({
      projectRoot: dir,
      packageManager: "pnpm",
    });
    expect(resolved.installMethod).toBe("project-installed");
    expect(resolved.command).toBe("pnpm");
    expect(resolved.args).toEqual(["exec", "codemap"]);
  });

  it("uses bunx for bun execute-local", async () => {
    const dir = makeFixture("bun-local", {
      "package.json": JSON.stringify({
        devDependencies: { "@stainless-code/codemap": "^1.0.0" },
      }),
      ...INSTALLED,
      "bun.lock": "",
    });
    const resolved = await resolveCodemapCliInvocation({
      projectRoot: dir,
      packageManager: "bun",
    });
    expect(resolved.installMethod).toBe("project-installed");
    expect(resolved.command).toBe("bunx");
    expect(resolved.args).toEqual(["codemap"]);
  });

  it("uses yarn exec for yarn execute-local", async () => {
    const dir = makeFixture("yarn-local", {
      "package.json": JSON.stringify({
        devDependencies: { "@stainless-code/codemap": "^1.0.0" },
      }),
      ...INSTALLED,
      "yarn.lock": "",
    });
    const resolved = await resolveCodemapCliInvocation({
      projectRoot: dir,
      packageManager: "yarn",
    });
    expect(resolved.installMethod).toBe("project-installed");
    expect(resolved.command).toBe("yarn");
    expect(resolved.args).toEqual(["exec", "codemap"]);
  });

  it("uses dlx-latest when codemap is not installed locally", async () => {
    const dir = makeFixture("dlx-fallback", {
      "package.json": JSON.stringify({ name: "no-codemap" }),
      "package-lock.json": "{}",
    });
    const resolved = await resolveCodemapCliInvocation({
      projectRoot: dir,
      packageManager: "npm",
    });
    expect(resolved.installMethod).toBe("dlx-latest");
    expect(resolved.command).toBe("npx");
    expect(resolved.args).toEqual(["@stainless-code/codemap@latest"]);
  });

  it("uses yarn berry exec for execute-local", async () => {
    const dir = makeFixture("yarn-berry-local", {
      "package.json": JSON.stringify({
        packageManager: "yarn@berry@4.0.0",
        devDependencies: { "@stainless-code/codemap": "^1.0.0" },
      }),
      ...INSTALLED,
      "yarn.lock": "",
    });
    const resolved = await resolveCodemapCliInvocation({
      projectRoot: dir,
      packageManager: "yarn@berry",
    });
    expect(resolved.installMethod).toBe("project-installed");
    expect(resolved.command).toBe("yarn");
    expect(resolved.args[0]).toBe("exec");
    expect(resolved.args).toContain("codemap");
  });

  it("uses dlx-pinned for a valid project pin before installed or declared", async () => {
    const dir = makeFixture("project-pin", {
      ".codemap/version": "  v1.2.3\n",
      "package.json": JSON.stringify({
        devDependencies: { "@stainless-code/codemap": "^1.0.0" },
      }),
      ...INSTALLED,
      "package-lock.json": "{}",
    });
    const resolved = await resolveCodemapCliInvocation({
      projectRoot: dir,
      packageManager: "npm",
      honorProjectPin: true,
    });
    expect(resolved.installMethod).toBe("dlx-pinned");
    expect(resolved.args).toEqual(["@stainless-code/codemap@1.2.3"]);
    expect(resolved.versionSource).toBe("project-pin");
    expect(resolved.pinPath).toBe(join(dir, ".codemap", "version"));
  });

  it("lets version input win over the project pin", async () => {
    const dir = makeFixture("version-input-pin", {
      ".codemap/version": "1.2.3\n",
      "package.json": JSON.stringify({ name: "x" }),
    });
    const resolved = await resolveCodemapCliInvocation({
      projectRoot: dir,
      packageManager: "npm",
      version: "2.0.0",
      honorProjectPin: true,
    });
    expect(resolved.installMethod).toBe("dlx-pinned");
    expect(resolved.args).toEqual(["@stainless-code/codemap@2.0.0"]);
    expect(resolved.versionSource).toBe("version-input");
    expect(resolved.pinPath).toBeUndefined();
  });

  it("finds the pin through stateDir", async () => {
    const dir = makeFixture("state-dir-pin", {
      "custom-state/version": "3.4.5",
      "package.json": JSON.stringify({ name: "x" }),
      "package-lock.json": "{}",
    });
    const resolved = await resolveCodemapCliInvocation({
      projectRoot: dir,
      packageManager: "npm",
      stateDir: "custom-state",
      honorProjectPin: true,
    });
    expect(resolved.installMethod).toBe("dlx-pinned");
    expect(resolved.args).toEqual(["@stainless-code/codemap@3.4.5"]);
    expect(resolved.pinPath).toBe(join(dir, "custom-state", "version"));
  });

  it("rejects an invalid or missing pin with the file name and value when honouring pins", async () => {
    for (const content of ["^1.2.3", "latest", ""]) {
      const dir = makeFixture(`bad-pin-${content}`, {
        ".codemap/version": content,
        "package.json": JSON.stringify({ name: "x" }),
      });
      const pinPath = join(dir, ".codemap", "version");
      await expect(
        resolveCodemapCliInvocation({
          projectRoot: dir,
          packageManager: "npm",
          honorProjectPin: true,
        }),
      ).rejects.toThrow(pinPath);
      await expect(
        resolveCodemapCliInvocation({
          projectRoot: dir,
          packageManager: "npm",
          honorProjectPin: true,
        }),
      ).rejects.toThrow(JSON.stringify(content));
    }
  });

  it("ignores the project pin unless the Action path opts in", async () => {
    const installed = makeFixture("pin-ignored-installed", {
      ".codemap/version": "^broken\n",
      "package.json": JSON.stringify({
        devDependencies: { "@stainless-code/codemap": "^1.0.0" },
      }),
      ...INSTALLED,
      "package-lock.json": "{}",
    });
    const local = await resolveCodemapCliInvocation({
      projectRoot: installed,
      packageManager: "npm",
    });
    expect(local.installMethod).toBe("project-installed");
    expect(local.versionSource).toBe("project-installed");
    expect(local.installedVia).toBe("node_modules");

    const declared = makeFixture("pin-ignored-declared", {
      ".codemap/version": "9.9.9\n",
      "package.json": JSON.stringify({
        devDependencies: { "@stainless-code/codemap": "^1.2.3" },
      }),
      "package-lock.json": "{}",
    });
    const fallback = await resolveCodemapCliInvocation({
      projectRoot: declared,
      packageManager: "npm",
    });
    expect(fallback.installMethod).toBe("dlx-pinned");
    expect(fallback.args).toEqual(["@stainless-code/codemap@^1.2.3"]);
    expect(fallback.versionSource).toBe("package.json-declared");
  });

  it("reports Yarn PnP as pnp rather than node_modules", async () => {
    const dir = makeFixture("yarn-pnp-declared", {
      ".pnp.cjs": "",
      "package.json": JSON.stringify({
        packageManager: "yarn@berry@4.0.0",
        devDependencies: { "@stainless-code/codemap": "^0.11.5" },
      }),
      "yarn.lock": "",
    });
    const resolved = await resolveCodemapCliInvocation({
      projectRoot: dir,
      packageManager: "yarn@berry",
    });
    expect(resolved.installMethod).toBe("project-installed");
    expect(resolved.versionSource).toBe("project-installed");
    expect(resolved.installedVia).toBe("pnp");
  });

  it("reads CODEMAP_STATE_DIR when empty or whitespace falls back like --state-dir", async () => {
    const dir = makeFixture("env-state-dir-pin", {
      ".codemap/version": "1.2.3\n",
      "custom-state/version": "4.5.6\n",
      "package.json": JSON.stringify({ name: "x" }),
      "package-lock.json": "{}",
    });
    for (const envValue of ["", "   "]) {
      process.env.CODEMAP_STATE_DIR = envValue;
      const resolved = await resolveCodemapCliInvocation({
        projectRoot: dir,
        packageManager: "npm",
        honorProjectPin: true,
      });
      expect(resolved.pinPath).toBe(join(dir, ".codemap", "version"));
      expect(resolved.args).toEqual(["@stainless-code/codemap@1.2.3"]);
    }
    process.env.CODEMAP_STATE_DIR = " custom-state ";
    const resolved = await resolveCodemapCliInvocation({
      projectRoot: dir,
      packageManager: "npm",
      honorProjectPin: true,
    });
    expect(resolved.pinPath).toBe(join(dir, "custom-state", "version"));
    expect(resolved.args).toEqual(["@stainless-code/codemap@4.5.6"]);
    delete process.env.CODEMAP_STATE_DIR;
  });

  it("rejects VERSION with shell metacharacters", async () => {
    const dir = makeFixture("version-bad-char", {
      "package.json": JSON.stringify({ name: "x" }),
    });
    await expect(
      resolveCodemapCliInvocation({
        projectRoot: dir,
        packageManager: "npm",
        version: "1.0.0;",
      }),
    ).rejects.toThrow(/invalid characters/);
  });

  it("rejects VERSION with embedded newline", async () => {
    const dir = makeFixture("version-newline", {
      "package.json": JSON.stringify({ name: "x" }),
    });
    await expect(
      resolveCodemapCliInvocation({
        projectRoot: dir,
        packageManager: "npm",
        version: "1.0.0\nlatest",
      }),
    ).rejects.toThrow(/line breaks/);
  });

  it("uses dlx-pinned when version is set", async () => {
    const dir = makeFixture("dlx-pinned", {
      "package.json": JSON.stringify({ name: "no-codemap" }),
      "package-lock.json": "{}",
    });
    const resolved = await resolveCodemapCliInvocation({
      projectRoot: dir,
      packageManager: "npm",
      version: "1.2.3",
    });
    expect(resolved.installMethod).toBe("dlx-pinned");
    expect(resolved.args).toEqual(["@stainless-code/codemap@1.2.3"]);
  });

  it("uses pnpm dlx when codemap is not installed locally", async () => {
    const dir = makeFixture("pnpm-dlx", {
      "package.json": JSON.stringify({ name: "no-codemap" }),
      "pnpm-lock.yaml": "lockfileVersion: 9\n",
    });
    const resolved = await resolveCodemapCliInvocation({
      projectRoot: dir,
      packageManager: "pnpm",
    });
    expect(resolved.installMethod).toBe("dlx-latest");
    expect(resolved.command).toBe("pnpm");
    expect(resolved.args[0]).toBe("dlx");
    expect(resolved.args).toContain("@stainless-code/codemap@latest");
  });

  it("uses npx for yarn classic dlx (detector quirk)", async () => {
    const dir = makeFixture("yarn-dlx", {
      "package.json": JSON.stringify({ name: "no-codemap" }),
      "yarn.lock": "",
    });
    const resolved = await resolveCodemapCliInvocation({
      projectRoot: dir,
      packageManager: "yarn",
    });
    expect(resolved.installMethod).toBe("dlx-latest");
    expect(resolved.command).toBe("npx");
    expect(resolved.args).toEqual(["@stainless-code/codemap@latest"]);
  });

  it("finds the project root through the nearest lockfile above the declaring package", async () => {
    const dir = makeFixture("pnp-parent", {
      ".pnp.cjs": "",
      "packages/a/package.json": JSON.stringify({
        name: "a",
        dependencies: { "@stainless-code/codemap": "1.2.3" },
      }),
    });
    const resolved = await resolveCodemapCliInvocation({
      projectRoot: join(dir, "packages", "a"),
      packageManager: "pnpm",
    });
    expect(resolved.installMethod).toBe("project-installed");
  });

  it.skipIf(process.platform === "win32")(
    "a relative PATH entry is not a global install",
    async () => {
      const dir = makeFixture("relative-path", {
        "bin/codemap": "#!/bin/sh\n",
      });
      chmodSync(join(dir, "bin", "codemap"), 0o755);
      const originalCwd = process.cwd();
      const originalPath = process.env.PATH;
      process.chdir(dir);
      process.env.PATH = "bin";
      try {
        const resolved = await resolveCodemapCliInvocation({
          projectRoot: dir,
          invocation: "global",
        });
        expect(resolved.globalFound).toBe(false);
      } finally {
        process.chdir(originalCwd);
        if (originalPath === undefined) delete process.env.PATH;
        else process.env.PATH = originalPath;
      }
    },
  );

  it("autodetects package manager from lockfile", async () => {
    const dir = makeFixture("autodetect-pnpm", {
      "package.json": JSON.stringify({ name: "no-codemap" }),
      "pnpm-lock.yaml": "lockfileVersion: 9\n",
    });
    const resolved = await resolveCodemapCliInvocation({ projectRoot: dir });
    expect(resolved.agent).toBe("pnpm");
  });

  it("autodetects yarn@berry from packageManager field", async () => {
    const dir = makeFixture("yarn-berry-autodetect", {
      "package.json": JSON.stringify({
        packageManager: "yarn@berry@4.0.0",
        name: "no-codemap",
      }),
      "yarn.lock": "",
    });
    const resolved = await resolveCodemapCliInvocation({ projectRoot: dir });
    expect(resolved.agent).toBe("yarn@berry");
    expect(resolved.installMethod).toBe("dlx-latest");
    expect(resolved.args[0]).toBe("dlx");
  });

  it("rejects unknown package-manager values", async () => {
    const dir = makeFixture("bad-pm", {
      "package.json": JSON.stringify({ name: "x" }),
    });
    await expect(
      resolveCodemapCliInvocation({
        projectRoot: dir,
        packageManager: "rye",
      }),
    ).rejects.toThrow(/not recognised/);
  });
});

describe("formatCodemapExec", () => {
  it("joins command and args", () => {
    expect(
      formatCodemapExec({ command: "pnpm", args: ["exec", "codemap"] }),
    ).toBe("pnpm exec codemap");
  });
});

describe("SAFE_CODEMAP_VERSION_RE", () => {
  it("accepts semver pins and dist-tags", () => {
    expect(SAFE_CODEMAP_VERSION_RE.test("1.2.3")).toBe(true);
    expect(SAFE_CODEMAP_VERSION_RE.test("latest")).toBe(true);
    expect(SAFE_CODEMAP_VERSION_RE.test("1.0.0-beta.1")).toBe(true);
  });

  it("rejects shell metacharacters", () => {
    expect(SAFE_CODEMAP_VERSION_RE.test("1.0.0;")).toBe(false);
  });
});

describe("buildCodemapMcpSpawn", () => {
  it("appends MCP tail args after invocation prefix", () => {
    expect(
      buildCodemapMcpSpawn({ command: "bunx", args: ["codemap"] }, true),
    ).toEqual({
      command: "bunx",
      args: ["codemap", "mcp", "--watch", "--root", "${workspaceFolder}"],
    });
  });

  it("omits workspace root when includeWorkspaceRoot is false", () => {
    expect(
      buildCodemapMcpSpawn({ command: "npx", args: ["codemap"] }, false),
    ).toEqual({
      command: "npx",
      args: ["codemap", "mcp", "--watch"],
    });
  });
});
