/**
 * TS ↔ mjs resolver parity — catches drift between `src/codemap-invocation.ts`
 * and `scripts/codemap-invocation.mjs`.
 */

import { describe, expect, it, beforeAll, afterAll } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  VERSION_PIN_RE as pinReFromShared,
  parseVersionPin,
  readVersionPin,
  resolveVersionPinPath,
} from "../src/application/version-pin.ts";
import {
  buildCodemapMcpSpawn as spawnFromTs,
  formatCodemapExec as execFromTs,
  normalizeSpawnCommand as normalizeFromTs,
  resolveCodemapCliInvocation as resolveFromTs,
  SAFE_CODEMAP_VERSION_RE as versionReFromTs,
} from "../src/codemap-invocation.ts";
import {
  buildCodemapMcpSpawn as spawnFromMjs,
  formatCodemapExec as execFromMjs,
  normalizeSpawnCommand as normalizeFromMjs,
  PIN_VERSION_RE as pinReFromMjs,
  resolveCodemapCliInvocation as resolveFromMjs,
  SAFE_CODEMAP_VERSION_RE as versionReFromMjs,
} from "./codemap-invocation.mjs";

let workRoot;
const originalStateDirEnv = process.env.CODEMAP_STATE_DIR;

beforeAll(() => {
  delete process.env.CODEMAP_STATE_DIR;
  workRoot = join(tmpdir(), `codemap-invocation-sync-${process.pid}`);
  rmSync(workRoot, { recursive: true, force: true });
  mkdirSync(workRoot, { recursive: true });
});

afterAll(() => {
  if (originalStateDirEnv === undefined) delete process.env.CODEMAP_STATE_DIR;
  else process.env.CODEMAP_STATE_DIR = originalStateDirEnv;
  rmSync(workRoot, { recursive: true, force: true });
});

const NAME = "@stainless-code/codemap";
const INSTALLED = { [`node_modules/${NAME}/package.json`]: "{}" };
const manifest = (devDependencies, rest) =>
  JSON.stringify({ ...rest, devDependencies });

function makeFixture(name, files) {
  const dir = join(workRoot, name);
  for (const [path, contents] of Object.entries(files)) {
    const filePath = join(dir, path);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, contents);
  }
  return dir;
}

/** @type {Array<{ label: string; fixture: Record<string, string>; opts: { projectRoot: string; packageManager?: string; version?: string; stateDir?: string; honorProjectPin?: boolean }; cwd?: string; expected?: string }>} */
const CASES = [
  {
    label: "pnpm execute-local",
    fixture: {
      ...INSTALLED,
      "package.json": JSON.stringify({
        devDependencies: { "@stainless-code/codemap": "^1.0.0" },
      }),
      "pnpm-lock.yaml": "lockfileVersion: 9\n",
    },
    opts: { projectRoot: "", packageManager: "pnpm" },
  },
  {
    label: "npm dlx-latest",
    fixture: {
      "package.json": JSON.stringify({ name: "empty" }),
      "package-lock.json": "{}",
    },
    opts: { projectRoot: "", packageManager: "npm" },
  },
  {
    label: "npm dlx-pinned",
    fixture: {
      "package.json": JSON.stringify({ name: "empty" }),
      "package-lock.json": "{}",
    },
    opts: { projectRoot: "", packageManager: "npm", version: "1.2.3" },
  },
  {
    label: "bun bunx local",
    fixture: {
      ...INSTALLED,
      "package.json": JSON.stringify({
        devDependencies: { "@stainless-code/codemap": "^1.0.0" },
      }),
      "bun.lock": "",
    },
    opts: { projectRoot: "", packageManager: "bun" },
  },
  {
    label: "yarn berry exec local",
    fixture: {
      ...INSTALLED,
      "package.json": JSON.stringify({
        packageManager: "yarn@berry@4.0.0",
        devDependencies: { "@stainless-code/codemap": "^1.0.0" },
      }),
      "yarn.lock": "",
    },
    opts: { projectRoot: "", packageManager: "yarn@berry" },
  },
  {
    label: "yarn classic exec local",
    fixture: {
      ...INSTALLED,
      "package.json": JSON.stringify({
        devDependencies: { "@stainless-code/codemap": "^1.0.0" },
      }),
      "yarn.lock": "",
    },
    opts: { projectRoot: "", packageManager: "yarn" },
  },
  {
    label: "pnpm dlx-latest",
    fixture: {
      "package.json": JSON.stringify({ name: "empty" }),
      "pnpm-lock.yaml": "lockfileVersion: 9\n",
    },
    opts: { projectRoot: "", packageManager: "pnpm" },
  },
  {
    label: "monorepo parent walk-up",
    fixture: {
      ...INSTALLED,
      "package.json": JSON.stringify({
        devDependencies: { "@stainless-code/codemap": "^1.0.0" },
      }),
      "pnpm-lock.yaml": "lockfileVersion: 9\n",
      "apps/web/package.json": JSON.stringify({ name: "web" }),
    },
    cwd: "apps/web",
    opts: { projectRoot: "", packageManager: "pnpm" },
  },
  {
    label: "yarn berry autodetect dlx",
    fixture: {
      "package.json": JSON.stringify({
        packageManager: "yarn@berry@4.0.0",
        name: "empty",
      }),
      "yarn.lock": "",
    },
    opts: { projectRoot: "" },
  },
];

const npm = (name, files, expected, cwd) => ({
  label: name,
  fixture: { "package-lock.json": "{}", ...files },
  opts: { projectRoot: "", packageManager: "npm" },
  expected,
  cwd,
});
const berry = (name, files, expected, cwd) => ({
  label: name,
  fixture: { "yarn.lock": "", ...files },
  opts: { projectRoot: "", packageManager: "yarn@berry" },
  expected,
  cwd,
});
const declares = (spec) => ({ "package.json": manifest({ [NAME]: spec }) });
const bare = { "package.json": manifest({ codemap: "9.9.9" }) };
const child = { "apps/web/package.json": bare["package.json"] };

const LOCAL = "project-installed: npx codemap";
const PNP = "project-installed: yarn exec codemap";
const LATEST = `dlx-latest: npx ${NAME}@latest`;
const BERRY_LATEST = `dlx-latest: yarn dlx ${NAME}@latest`;

CASES.push(
  {
    label: "project pin wins over installed copy",
    fixture: {
      ".codemap/version": "  v1.2.3\n",
      ...INSTALLED,
      ...declares("^1.0.0"),
      "package-lock.json": "{}",
    },
    opts: {
      projectRoot: "",
      packageManager: "npm",
      honorProjectPin: true,
    },
    expected: `dlx-pinned: npx ${NAME}@1.2.3`,
  },
  {
    label: "version input wins over project pin",
    fixture: {
      ".codemap/version": "1.2.3\n",
      ...declares("^1.0.0"),
      "package-lock.json": "{}",
    },
    opts: {
      projectRoot: "",
      packageManager: "npm",
      version: "2.0.0",
      honorProjectPin: true,
    },
    expected: `dlx-pinned: npx ${NAME}@2.0.0`,
  },
  {
    label: "project pin via stateDir",
    fixture: {
      "custom-state/version": "3.4.5",
      ...declares("^1.0.0"),
      "package-lock.json": "{}",
    },
    opts: {
      projectRoot: "",
      packageManager: "npm",
      stateDir: "custom-state",
      honorProjectPin: true,
    },
    expected: `dlx-pinned: npx ${NAME}@3.4.5`,
  },
  npm("installed but undeclared", { ...INSTALLED }, LOCAL),
  npm("bare codemap", { ...bare }, LATEST),
  npm(
    "bare codemap in node_modules",
    { ...bare, "node_modules/codemap/package.json": "{}" },
    LATEST,
  ),
  npm(
    "bare child, parent declares",
    { ...declares("0.11.5"), ...child },
    `dlx-pinned: npx ${NAME}@0.11.5`,
    "apps/web",
  ),
  npm(
    "nearest declaration wins",
    {
      ...declares("0.11.5"),
      "apps/web/package.json": manifest({ [NAME]: "next" }),
    },
    LATEST,
    "apps/web",
  ),
  berry("pnp declared", { ...declares("0.11.5"), ".pnp.cjs": "" }, PNP),
  berry("pnp legacy file", { ...declares("0.11.5"), ".pnp.js": "" }, PNP),
  npm(
    "own lockfile inside a pnp repository",
    {
      ".pnp.cjs": "",
      "tools/package.json": manifest({ [NAME]: "0.11.5" }),
      "tools/package-lock.json": "{}",
    },
    `dlx-pinned: npx ${NAME}@0.11.5`,
    "tools",
  ),
  npm(
    "unreadable nearest declaration",
    {
      ...declares("0.11.5"),
      "apps/web/package.json": manifest({ [NAME]: 7 }),
    },
    LATEST,
    "apps/web",
  ),
  berry("pnp bare codemap", { ...bare, ".pnp.cjs": "" }, BERRY_LATEST),
  berry(
    "pnp undeclared",
    { "package.json": "{}", ".pnp.cjs": "" },
    BERRY_LATEST,
  ),
  berry(
    "pnp bare child, parent declares",
    { ...declares("0.11.5"), ...child, ".pnp.cjs": "" },
    PNP,
    "apps/web",
  ),
  ...[
    "0.11.5",
    "^0.11.5",
    "~0.11.5",
    "1.0.0-beta.2",
    "^1.0.0-rc.1",
    "1.2.3+build.5",
  ].map((spec, i) =>
    npm(
      `runs declared ${i}`,
      declares(spec),
      `dlx-pinned: npx ${NAME}@${spec}`,
    ),
  ),
  ...[
    "",
    "1",
    "1.2",
    "^0.11",
    "1.x",
    "1.2.x",
    "*",
    "latest",
    "next",
    "v1.2.3",
    "=1.2.3",
    ">=1.2.3",
    "<2.0.0",
    "1.2.3 || 2.0.0",
    "1.2.3 - 2.0.0",
    "workspace:*",
    "workspace:^1.2.3",
    "file:../codemap",
    "link:../codemap",
    "catalog:",
    "npm:codemap@1.2.3",
    "git+https://example.com/codemap.git",
    "https://example.com/codemap.tgz",
    "owner/repo",
    "1.2.3;id",
    "1.2.3|sh",
    "1.2.3&&id",
    "1.2.3>out",
    "$(id)",
    "^$(id)",
    "1.2.3-$(id)",
    "`id`",
    "1.2.3\nid",
    "1.2.3 --registry=https://example.com",
    "--registry=https://example.com",
    "1.2.3-.",
    "1.2.3-a..b",
    "01.2.3",
    7,
  ].map((spec, i) => npm(`ignores declared ${i}`, declares(spec), LATEST)),
);

describe("codemap-invocation TS ↔ mjs sync", () => {
  for (const testCase of CASES) {
    it(`resolveCodemapCliInvocation: ${testCase.label}`, async () => {
      const dir = makeFixture(
        testCase.label.replace(/\s+/g, "-"),
        testCase.fixture,
      );
      const projectRoot = join(dir, testCase.cwd ?? "");
      const opts = { ...testCase.opts, projectRoot };
      const ts = await resolveFromTs(opts);
      const mjs = await resolveFromMjs(opts);
      expect(mjs).toEqual(ts);
      if (testCase.expected !== undefined) {
        const exec = [ts.command, ...ts.args].join(" ");
        expect(`${ts.installMethod}: ${exec}`).toBe(testCase.expected);
      }
    });
  }

  it("normalizeSpawnCommand matches", () => {
    expect(normalizeFromMjs("bun", ["x", "codemap"])).toEqual(
      normalizeFromTs("bun", ["x", "codemap"]),
    );
    expect(normalizeFromMjs("pnpm", ["exec", "codemap"])).toEqual(
      normalizeFromTs("pnpm", ["exec", "codemap"]),
    );
  });

  it("buildCodemapMcpSpawn matches", () => {
    const prefix = { command: "npx", args: ["codemap"] };
    expect(spawnFromMjs(prefix, true)).toEqual(spawnFromTs(prefix, true));
    expect(spawnFromMjs(prefix, false)).toEqual(spawnFromTs(prefix, false));
  });

  it("formatCodemapExec matches", () => {
    const prefix = { command: "pnpm", args: ["exec", "codemap"] };
    expect(execFromMjs(prefix)).toEqual(execFromTs(prefix));
  });

  it("SAFE_CODEMAP_VERSION_RE matches", () => {
    expect(String(versionReFromMjs)).toBe(String(versionReFromTs));
  });

  it("PIN_VERSION_RE matches", () => {
    expect(String(pinReFromMjs)).toBe(String(pinReFromShared));
  });

  it("invalid pin errors match", async () => {
    const dir = makeFixture("sync-invalid-pin", {
      ".codemap/version": "^1.2.3\n",
      "package.json": "{}",
      "package-lock.json": "{}",
    });
    const opts = {
      projectRoot: dir,
      packageManager: "npm",
      honorProjectPin: true,
    };
    let tsMessage = "";
    let mjsMessage = "";
    try {
      await resolveFromTs(opts);
    } catch (err) {
      tsMessage = err instanceof Error ? err.message : String(err);
    }
    try {
      await resolveFromMjs(opts);
    } catch (err) {
      mjsMessage = err instanceof Error ? err.message : String(err);
    }
    expect(mjsMessage).toBe(tsMessage);
    expect(mjsMessage).toContain(join(dir, ".codemap", "version"));
    expect(mjsMessage).toContain('"^1.2.3"');
  });

  it("ignores the project pin by default in both resolvers", async () => {
    const dir = makeFixture("sync-pin-default-off", {
      ".codemap/version": "^1.2.3\n",
      "package.json": "{}",
      "package-lock.json": "{}",
    });
    const opts = { projectRoot: dir, packageManager: "npm" };
    const ts = await resolveFromTs(opts);
    const mjs = await resolveFromMjs(opts);
    expect(mjs).toEqual(ts);
    expect(ts.installMethod).toBe("dlx-latest");
    expect(ts.args).toEqual([`${NAME}@latest`]);
  });

  const STATE_DIR_CASES = [
    {
      label: "default",
      stateDir: undefined,
      env: undefined,
      expectedRel: ".codemap/version",
    },
    {
      label: "empty env",
      stateDir: undefined,
      env: "",
      expectedRel: ".codemap/version",
    },
    {
      label: "whitespace env",
      stateDir: undefined,
      env: "   ",
      expectedRel: ".codemap/version",
    },
    {
      label: "trimmed env",
      stateDir: undefined,
      env: "  custom-state  ",
      expectedRel: "custom-state/version",
    },
    {
      label: "empty flag falls back to env",
      stateDir: "   ",
      env: "env-state",
      expectedRel: "env-state/version",
    },
    {
      label: "flag wins over env and trims",
      stateDir: " flag-state ",
      env: "env-state",
      expectedRel: "flag-state/version",
    },
  ];

  for (const testCase of STATE_DIR_CASES) {
    it(`pin path parity: ${testCase.label}`, async () => {
      const dir = makeFixture(
        `sync-state-${testCase.label.replace(/\s+/g, "-")}`,
        {
          [testCase.expectedRel]: "1.2.3\n",
          "package.json": "{}",
          "package-lock.json": "{}",
        },
      );
      const envBefore = process.env.CODEMAP_STATE_DIR;
      try {
        if (testCase.env === undefined) delete process.env.CODEMAP_STATE_DIR;
        else process.env.CODEMAP_STATE_DIR = testCase.env;
        const opts = {
          projectRoot: dir,
          packageManager: "npm",
          ...(testCase.stateDir === undefined
            ? {}
            : { stateDir: testCase.stateDir }),
          honorProjectPin: true,
        };
        const ts = await resolveFromTs(opts);
        const mjs = await resolveFromMjs(opts);
        expect(mjs).toEqual(ts);
        expect(ts.installMethod).toBe("dlx-pinned");
        expect(ts.args).toEqual([`${NAME}@1.2.3`]);
        expect(ts.pinPath).toBe(join(dir, testCase.expectedRel));
        expect(
          resolveVersionPinPath(dir, {
            stateDir: testCase.stateDir,
            env: testCase.env,
          }),
        ).toBe(ts.pinPath);
        expect(readVersionPin(ts.pinPath)).toBe("1.2.3");
      } finally {
        if (envBefore === undefined) delete process.env.CODEMAP_STATE_DIR;
        else process.env.CODEMAP_STATE_DIR = envBefore;
      }
    });
  }

  const PIN_CASES = [
    "1.2.3",
    "  v1.2.3\n",
    "v0.0.1\n",
    "1.2.3-beta.1+build.5",
    "^1.2.3",
    "latest",
    "",
    "   ",
    "1.2.3 4.5.6",
    "1.2.3\n2.0.0",
    "V1.2.3",
    "v 1.2.3",
    "1.2",
    "1.2.3-",
    "1.2.3-a..b",
  ];

  for (const [index, content] of PIN_CASES.entries()) {
    it(`pin format parity: ${JSON.stringify(content)}`, async () => {
      const dir = makeFixture(`sync-pin-${index}`, {
        ".codemap/version": content,
        "package.json": "{}",
        "package-lock.json": "{}",
      });
      const pinPath = join(dir, ".codemap", "version");
      const opts = {
        projectRoot: dir,
        packageManager: "npm",
        honorProjectPin: true,
      };
      const attempt = async (resolve) => {
        try {
          return { ok: true, value: await resolve(opts) };
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      };
      const ts = await attempt(resolveFromTs);
      const mjs = await attempt(resolveFromMjs);
      expect(mjs).toEqual(ts);
      if (ts.ok) {
        const expectedPin = content.trim().replace(/^v/, "");
        expect(ts.value.installMethod).toBe("dlx-pinned");
        expect(ts.value.args).toEqual([`${NAME}@${expectedPin}`]);
        expect(readVersionPin(pinPath)).toBe(expectedPin);
        expect(parseVersionPin(content, pinPath)).toBe(expectedPin);
      } else {
        expect(ts.error).toContain(pinPath);
        let sharedError = "";
        try {
          parseVersionPin(content, pinPath);
        } catch (err) {
          sharedError = err instanceof Error ? err.message : String(err);
        }
        expect(sharedError).toBe(ts.error);
      }
    });
  }
});
