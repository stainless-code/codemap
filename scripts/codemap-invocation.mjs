#!/usr/bin/env node
// @ts-check
/** Keep in sync with `src/codemap-invocation.ts`. */

import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { resolveCommand } from "package-manager-detector/commands";
import { detect } from "package-manager-detector/detect";

/** @typedef {"project-installed" | "dlx-pinned" | "dlx-latest" | "global"} CodemapInstallMethod */
/** @typedef {"version-input" | "project-pin" | "project-installed" | "package.json-declared" | "latest"} CodemapVersionSource */
/** @typedef {{ command: string; args: string[]; installMethod: CodemapInstallMethod; agent: string; versionSource?: CodemapVersionSource; pinPath?: string; installedVia?: "node_modules" | "pnp" }} ResolvedCodemapInvocation */
/** @typedef {Pick<ResolvedCodemapInvocation, "command" | "args">} CodemapInvocationPrefix */

/** @type {"@stainless-code/codemap"} */
export const CODEMAP_PUBLISHED_NAME = "@stainless-code/codemap";

const VALID_AGENTS = new Set(["npm", "pnpm", "yarn", "yarn@berry", "bun"]);

export const SAFE_CODEMAP_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+^-]*$/;

export const PIN_VERSION_RE =
  /^\d+\.\d+\.\d+(?:-[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)?(?:\+[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)?$/;

const DECLARED_VERSION_RE =
  /^[~^]?(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}(-[\dA-Za-z-]+(\.[\dA-Za-z-]+)*)?(\+[\dA-Za-z-]+(\.[\dA-Za-z-]+)*)?$/;

const PNP_FILES = [".pnp.cjs", ".pnp.js"];
const LOCKFILES = [
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
];

/**
 * MCP JSON: `bunx`, not `bun` + `x`.
 * @param {string} command
 * @param {string[]} args
 * @returns {{ command: string; args: string[] }}
 */
export function normalizeSpawnCommand(command, args) {
  if (command === "bun" && args[0] === "x") {
    return { command: "bunx", args: args.slice(1) };
  }
  return { command, args };
}

/** @param {string} dir @returns {string | undefined} */
function declaredCodemapSpec(dir) {
  const manifestPath = join(dir, "package.json");
  if (!existsSync(manifestPath)) return undefined;
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    for (const bucket of [
      manifest.dependencies,
      manifest.devDependencies,
      manifest.optionalDependencies,
    ]) {
      const spec = bucket?.[CODEMAP_PUBLISHED_NAME];
      if (spec !== undefined) return typeof spec === "string" ? spec : "";
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * @param {string} startDir
 * @param {(dir: string) => boolean} matches
 * @returns {string | undefined}
 */
function findUp(startDir, matches) {
  let dir = startDir;
  for (;;) {
    if (matches(dir)) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** @param {string} dir @param {readonly string[]} names @returns {boolean} */
function hasAny(dir, names) {
  return names.some((name) => existsSync(join(dir, name)));
}

/**
 * @param {string} workingDir
 * @returns {{ installed: boolean; installedVia?: "node_modules" | "pnp"; declaredVersion: string | undefined }}
 */
function inspectProjectCodemap(workingDir) {
  const declaringDir = findUp(
    workingDir,
    (dir) => declaredCodemapSpec(dir) !== undefined,
  );
  const inNodeModules = findUp(workingDir, (dir) =>
    existsSync(
      join(dir, "node_modules", CODEMAP_PUBLISHED_NAME, "package.json"),
    ),
  );
  if (declaringDir === undefined) {
    return {
      installed: inNodeModules !== undefined,
      ...(inNodeModules === undefined
        ? {}
        : { installedVia: /** @type {const} */ ("node_modules") }),
      declaredVersion: undefined,
    };
  }
  // The nearest lockfile marks the project that a package belongs to.
  const projectRoot = findUp(declaringDir, (dir) =>
    hasAny(dir, [...PNP_FILES, ...LOCKFILES]),
  );
  const usesPnp = projectRoot !== undefined && hasAny(projectRoot, PNP_FILES);
  /** @type {"node_modules" | "pnp" | undefined} */
  const installedVia =
    inNodeModules !== undefined ? "node_modules" : usesPnp ? "pnp" : undefined;
  const spec = declaredCodemapSpec(declaringDir)?.trim() ?? "";
  return {
    installed: installedVia !== undefined,
    ...(installedVia === undefined ? {} : { installedVia }),
    declaredVersion: DECLARED_VERSION_RE.test(spec) ? spec : undefined,
  };
}

/** @param {string} version */
function validateCodemapVersionInput(version) {
  if (version === "") return;
  if (version.includes("\n") || version.includes("\r")) {
    throw new Error("VERSION must not contain line breaks.");
  }
  if (!SAFE_CODEMAP_VERSION_RE.test(version)) {
    throw new Error(
      `VERSION "${version}" contains invalid characters. Use a semver pin or dist-tag (e.g. 1.2.3, latest).`,
    );
  }
}

/** @param {string | undefined} value @returns {string | undefined} */
function cleanStateDirValue(value) {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

/** @param {string} projectRoot @param {string | undefined} stateDir @returns {string} */
function pinFilePath(projectRoot, stateDir) {
  const raw =
    cleanStateDirValue(stateDir) ??
    cleanStateDirValue(process.env.CODEMAP_STATE_DIR) ??
    ".codemap";
  return join(isAbsolute(raw) ? raw : resolve(projectRoot, raw), "version");
}

/** @param {string} pinPath @returns {string | undefined} */
function readProjectPin(pinPath) {
  if (!existsSync(pinPath)) return undefined;
  let raw;
  try {
    raw = readFileSync(pinPath, "utf8");
  } catch (err) {
    throw new Error(
      `could not read the version pin in ${pinPath} (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  const pin = raw.trim().replace(/^v/, "");
  if (/[\s]/.test(pin) || !PIN_VERSION_RE.test(pin)) {
    throw new Error(
      `invalid version pin in ${pinPath}: ${JSON.stringify(raw.trim().slice(0, 60))} is not one exact version (expected e.g. 0.12.0)`,
    );
  }
  return pin;
}

/** `package-manager-detector` reports Berry as `{ agent: "yarn", version: "berry" }`. */
/** @param {{ agent?: string; version?: string } | null | undefined} detected @returns {string} */
function normalizeDetectedAgent(detected) {
  const agent = detected?.agent ?? "npm";
  if (agent === "yarn" && detected?.version === "berry") {
    return "yarn@berry";
  }
  return agent;
}

/**
 * @param {{ projectRoot: string; packageManager?: string; version?: string; stateDir?: string; honorProjectPin?: boolean }} opts
 * @returns {Promise<ResolvedCodemapInvocation>}
 */
export async function resolveCodemapCliInvocation(opts) {
  const projectRoot = opts.projectRoot;
  const versionInput = (opts.version ?? "").trim();
  validateCodemapVersionInput(versionInput);

  let agent = (opts.packageManager ?? "").trim();
  if (agent !== "" && !VALID_AGENTS.has(agent)) {
    throw new Error(
      `package-manager "${agent}" not recognised. Expected one of: ${[...VALID_AGENTS].join(", ")}.`,
    );
  }

  const pinPath =
    versionInput === "" && opts.honorProjectPin === true
      ? pinFilePath(projectRoot, opts.stateDir)
      : undefined;
  const pinnedVersion =
    pinPath === undefined ? undefined : readProjectPin(pinPath);

  if (agent === "") {
    const detected = await detect({ cwd: projectRoot });
    agent = normalizeDetectedAgent(detected);
  }

  /** @type {"execute" | "execute-local"} */
  let intent;
  /** @type {string[]} */
  let commandArgs;
  /** @type {CodemapInstallMethod} */
  let installMethod;
  /** @type {CodemapVersionSource} */
  let versionSource;
  /** @type {"node_modules" | "pnp" | undefined} */
  let installedVia;
  if (versionInput !== "") {
    intent = "execute";
    commandArgs = [`${CODEMAP_PUBLISHED_NAME}@${versionInput}`];
    installMethod = "dlx-pinned";
    versionSource = "version-input";
  } else if (pinnedVersion !== undefined) {
    intent = "execute";
    commandArgs = [`${CODEMAP_PUBLISHED_NAME}@${pinnedVersion}`];
    installMethod = "dlx-pinned";
    versionSource = "project-pin";
  } else {
    const inspected = inspectProjectCodemap(projectRoot);
    if (inspected.installed) {
      intent = "execute-local";
      commandArgs = ["codemap"];
      installMethod = "project-installed";
      versionSource = "project-installed";
      installedVia = inspected.installedVia;
    } else {
      intent = "execute";
      commandArgs = [
        `${CODEMAP_PUBLISHED_NAME}@${inspected.declaredVersion ?? "latest"}`,
      ];
      installMethod = inspected.declaredVersion ? "dlx-pinned" : "dlx-latest";
      versionSource = inspected.declaredVersion
        ? "package.json-declared"
        : "latest";
    }
  }

  const resolved = resolveCommand(agent, intent, commandArgs);
  if (resolved === null) {
    throw new Error(
      `package-manager-detector returned null for agent="${agent}", intent="${intent}". ` +
        `Check that the agent supports this intent (npm/pnpm/yarn/yarn@berry/bun execute-local or dlx).`,
    );
  }
  const normalized = normalizeSpawnCommand(resolved.command, resolved.args);
  return {
    ...normalized,
    installMethod,
    agent,
    versionSource,
    ...(versionSource === "project-pin" && pinPath !== undefined
      ? { pinPath }
      : {}),
    ...(installedVia === undefined ? {} : { installedVia }),
  };
}

/** @param {boolean | undefined} includeWorkspaceRoot @returns {string[]} */
function codemapMcpTailArgs(includeWorkspaceRoot) {
  const args = ["mcp", "--watch"];
  if (includeWorkspaceRoot === true) {
    args.push("--root", "${workspaceFolder}");
  }
  return args;
}

/**
 * @param {CodemapInvocationPrefix} invocation
 * @param {boolean | undefined} includeWorkspaceRoot
 * @returns {{ command: string; args: string[] }}
 */
export function buildCodemapMcpSpawn(invocation, includeWorkspaceRoot) {
  return {
    command: invocation.command,
    args: [...invocation.args, ...codemapMcpTailArgs(includeWorkspaceRoot)],
  };
}

/** Action `GITHUB_OUTPUT`. @param {CodemapInvocationPrefix} invocation @returns {string} */
export function formatCodemapExec(invocation) {
  return [invocation.command, ...invocation.args].join(" ");
}
