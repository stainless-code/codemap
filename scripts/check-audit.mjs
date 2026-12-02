#!/usr/bin/env node
/**
 * CI audit gate — blocks high/critical advisories in what users install.
 *
 * Two gates:
 *   1. Runtime (no exceptions) — high/critical in root `dependencies`
 *      closure from `bun.lock` fails.
 *   2. Docs/dev — high/critical fails unless allowlisted with reason/expires.
 *
 * Run as: `bun scripts/check-audit.mjs` (CLI) or import helpers in tests.
 */

import { execSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const ALLOWLIST_PATH = join(ROOT, ".github", "audit-allowlist.json");
const LOCK_PATH = join(ROOT, "bun.lock");
const PACKAGE_JSON_PATH = join(ROOT, "package.json");

const GHSA_RE = /^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * @param {string} s
 * @returns {boolean}
 */
export function isValidDateString(s) {
  if (typeof s !== "string" || !DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return false;
  return d.toISOString().slice(0, 10) === s;
}

/**
 * @param {string} version
 * @param {string} other
 * @returns {number}
 */
export function compareVersions(version, other) {
  const a = version.split(".").map((p) => Number(p) || 0);
  const b = other.split(".").map((p) => Number(p) || 0);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const da = a[i] ?? 0;
    const db = b[i] ?? 0;
    if (da < db) return -1;
    if (da > db) return 1;
  }
  return 0;
}

/**
 * Totally minimal semver range check — only the forms bun audit emits
 * (`<x.y.z`, `>=x.y.z <w.x.y`, `<=x.y.z`, `>=a <b`). Other forms fail closed.
 * @param {string} version
 * @param {string} range
 * @returns {boolean}
 */
export function satisfies(version, range) {
  if (typeof version !== "string" || typeof range !== "string") return false;
  const tokens = range.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  for (const tok of tokens) {
    const m = /^(>=|<=|>|<|==|=)?(.+)$/.exec(tok);
    if (!m) return false;
    const op = m[1] ?? "=";
    const ver = m[2];
    if (!/^\d+(\.\d+)*/.test(ver)) return false;
    const cmp = compareVersions(version, ver);
    if (op === ">=" && cmp < 0) return false;
    if (op === "<=" && cmp > 0) return false;
    if (op === ">" && cmp <= 0) return false;
    if (op === "<" && cmp >= 0) return false;
    if ((op === "==" || op === "=") && cmp !== 0) return false;
  }
  return true;
}

/**
 * @param {string} url
 * @returns {string | null}
 */
export function extractGhsa(url) {
  if (typeof url !== "string") return null;
  const part = url.split("/").pop() ?? "";
  const m = /GHSA-[a-z0-9-]{4,}-[a-z0-9-]{4,}-[a-z0-9-]{4,}/i.exec(part);
  return m ? m[0] : null;
}

/**
 * @param {unknown} text
 * @returns {any}
 */
export function parseBunLock(text) {
  if (typeof text !== "string") throw new Error("bun.lock must be a string");
  const cleaned = text.replace(/,\s*([}\]])/g, "$1");
  try {
    return JSON.parse(cleaned);
  } catch (err) {
    throw new Error(
      `failed to parse bun.lock: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * @param {any} lockObj
 * @returns {{ packages: Set<string>; versions: Map<string, string> }}
 */
export function computeRuntime(lockObj) {
  if (!lockObj || typeof lockObj !== "object")
    throw new Error("unexpected bun.lock shape");
  const workspaces = lockObj["workspaces"];
  const packages = lockObj["packages"];
  if (
    !workspaces ||
    typeof workspaces !== "object" ||
    !workspaces[""] ||
    !packages ||
    typeof packages !== "object"
  ) {
    throw new Error(
      "unexpected bun.lock shape: missing workspaces or packages",
    );
  }
  const rootDeps = workspaces[""]?.dependencies;
  if (!rootDeps || typeof rootDeps !== "object")
    throw new Error("unexpected bun.lock shape: root dependencies missing");

  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {string[]} */
  const queue = Object.keys(rootDeps);
  while (queue.length > 0) {
    const name = queue.shift();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const entry = packages[name];
    if (!entry || !Array.isArray(entry)) continue;
    const meta = entry[2] ?? {};
    const deps = meta?.dependencies ?? {};
    for (const dep of Object.keys(deps)) {
      if (!seen.has(dep)) queue.push(dep);
    }
  }

  /** @type {Map<string, string>} */
  const versions = new Map();
  for (const name of seen) {
    const entry = packages[name];
    if (!entry || !Array.isArray(entry) || typeof entry[0] !== "string")
      continue;
    const spec = entry[0];
    const at = spec.lastIndexOf("@");
    if (at <= 0) continue;
    const ver = spec.slice(at + 1);
    if (ver) versions.set(name, ver);
  }

  return { packages: seen, versions };
}

/**
 * @param {unknown} entries
 * @param {string} today
 * @returns {{ errors: string[]; warnings: string[] }}
 */
export function validateAllowlist(entries, today) {
  /** @type {string[]} */
  const errors = [];
  if (!Array.isArray(entries)) {
    errors.push(".github/audit-allowlist.json must be a JSON array");
    return { errors, warnings: [] };
  }
  if (!isValidDateString(today)) {
    errors.push(`invalid today date "${today}" (expected YYYY-MM-DD)`);
  }
  /** @type {Map<string, number>} */
  const seen = new Map();
  entries.forEach((entry, idx) => {
    const label = `allowlist[${idx}]`;
    if (!entry || typeof entry !== "object") {
      errors.push(`${label} must be an object`);
      return;
    }
    const e = /** @type {Record<string, unknown>} */ (entry);
    const id = e["id"];
    const reason = e["reason"];
    const expires = e["expires"];
    const pkg = e["package"];
    if (typeof id !== "string" || !GHSA_RE.test(id)) {
      errors.push(
        `${label} has bad id "${String(id)}" (expected GHSA-xxxx-xxxx-xxxx)`,
      );
    } else {
      const key = id.toLowerCase();
      if (seen.has(key)) {
        errors.push(
          `allowlist[${seen.get(key)}] and ${label} duplicate id "${id}"`,
        );
      } else {
        seen.set(key, idx);
      }
    }
    if (typeof reason !== "string" || reason.trim() === "") {
      errors.push(`${label} (${String(id)}) missing reason`);
    }
    if (typeof pkg !== "string" || pkg.trim() === "") {
      errors.push(`${label} (${String(id)}) missing package`);
    }
    if (typeof expires !== "string" || !isValidDateString(expires)) {
      errors.push(
        `${label} (${String(id)}) has bad expires "${String(expires)}" (expected YYYY-MM-DD)`,
      );
    } else if (isValidDateString(today) && expires < today) {
      errors.push(
        `${label} (${String(id)}) expired on ${expires} (today ${today})`,
      );
    }
  });
  return { errors, warnings: [] };
}

/**
 * @param {unknown} auditObj
 * @param {unknown} allowlist
 * @param {{ packages: Set<string>; versions: Map<string, string> } | Set<string> | undefined} runtime
 * @param {string} today
 * @returns {{ failures: string[]; warnings: string[] }}
 */
export function checkAudit(auditObj, allowlist, runtime, today) {
  /** @type {string[]} */
  const failures = [];
  /** @type {string[]} */
  const warnings = [];

  if (!isValidDateString(today)) {
    failures.push(`invalid today date "${today}" (expected YYYY-MM-DD)`);
    return { failures, warnings };
  }

  if (!auditObj || typeof auditObj !== "object" || Array.isArray(auditObj)) {
    failures.push(
      "bun audit output was not a JSON object (tool failure, not zero advisories)",
    );
    return { failures, warnings };
  }
  if (!Array.isArray(allowlist)) {
    failures.push("allowlist must be a JSON array");
    return { failures, warnings };
  }

  const { errors } = validateAllowlist(allowlist, today);
  if (errors.length > 0) {
    failures.push(...errors);
    return { failures, warnings };
  }

  // Normalize runtime input
  /** @type {Set<string>} */
  let runtimePackages;
  /** @type {Map<string, string> | undefined} */
  let runtimeVersions;
  if (runtime instanceof Set) {
    runtimePackages = runtime;
    runtimeVersions = undefined;
  } else if (runtime && typeof runtime === "object" && "packages" in runtime) {
    const r =
      /** @type {{ packages: Set<string>; versions: Map<string,string> }} */ (
        runtime
      );
    runtimePackages = r.packages;
    runtimeVersions = r.versions;
  } else {
    failures.push("invalid runtimePackages");
    return { failures, warnings };
  }

  /** @type {Map<string, { id: string; package: string }>} */
  const allowMap = new Map();
  for (const e of /** @type {Array<any>} */ (allowlist)) {
    allowMap.set(String(e.id).toLowerCase(), {
      id: String(e.id),
      package: String(e.package),
    });
  }

  /** @type {Set<string>} */
  const matched = new Set();

  // Validate audit shape
  for (const [pkg, advisories] of Object.entries(auditObj)) {
    if (!Array.isArray(advisories)) {
      failures.push(
        `bun audit output shape invalid for package "${pkg}" (expected array)`,
      );
      return { failures, warnings };
    }
    for (const adv of advisories) {
      if (!adv || typeof adv !== "object") {
        failures.push(
          `bun audit output shape invalid for package "${pkg}" (advisory not object)`,
        );
        return { failures, warnings };
      }
      const a = /** @type {Record<string, unknown>} */ (adv);
      const sev =
        typeof a["severity"] === "string"
          ? String(a["severity"]).toLowerCase()
          : "";
      if (sev !== "high" && sev !== "critical") continue;
      const url = typeof a["url"] === "string" ? String(a["url"]) : "";
      const ghsa = extractGhsa(url);
      if (!ghsa) {
        failures.push(
          `bun audit advisory for "${pkg}" missing GHSA url (got "${url}")`,
        );
        return { failures, warnings };
      }
      const vuln =
        typeof a["vulnerable_versions"] === "string"
          ? String(a["vulnerable_versions"])
          : "";
      // Determine if runtime
      let isRuntime = false;
      if (runtimeVersions) {
        const ver = runtimeVersions.get(pkg);
        if (ver) {
          if (vuln && satisfies(ver, vuln)) isRuntime = true;
          // Without version info, fall back to package presence
          // But version check already decides: if ver not satisfies, not runtime
        } else {
          // Package name in set but version unknown: treat as runtime
          isRuntime = runtimePackages.has(pkg);
        }
      } else {
        isRuntime = runtimePackages.has(pkg);
      }

      const allowEntry = allowMap.get(ghsa.toLowerCase());
      if (isRuntime) {
        failures.push(
          `runtime ${sev} ${ghsa} for ${pkg} (allowlisted runtime still fails): ${ainTitle(a)}`,
        );
        matched.add(ghsa.toLowerCase());
        continue;
      }
      if (allowEntry) {
        // Check package matches if present in allow entry
        if (allowEntry.package !== pkg) {
          // Still counts as not matched for this package, but we record as matched if same GHSA id appears elsewhere?
          // For now, treat as not allowlisted for this package
          failures.push(
            `high/critical ${sev} ${ghsa} for ${pkg} not allowlisted for this package (allowlist covers ${allowEntry.package})`,
          );
          matched.add(ghsa.toLowerCase());
        } else {
          matched.add(ghsa.toLowerCase());
          continue;
        }
      } else {
        failures.push(
          `high/critical ${sev} ${ghsa} for ${pkg} not in allowlist: ${ainTitle(a)}`,
        );
      }
    }
  }

  for (const e of /** @type {Array<any>} */ (allowlist)) {
    const id = String(e.id);
    if (!matched.has(id.toLowerCase())) {
      warnings.push(
        `allowlist ${id} for ${String(e.package)} is stale (no matching advisory)`,
      );
    }
  }

  return { failures, warnings };
}

/**
 * @param {Record<string, unknown>} a
 * @returns {string}
 */
function ainTitle(a) {
  return String(a["title"] ?? a["url"] ?? "");
}

/**
 * @param {string} path
 * @returns {unknown}
 */
function readJsonFile(path) {
  const txt = readFileSync(path, "utf8");
  try {
    return JSON.parse(txt);
  } catch (err) {
    throw new Error(
      `failed to parse ${path}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * @returns {Record<string, unknown>}
 */
function runBunAudit() {
  /** @type {Record<string, unknown>} */
  let out;
  try {
    out = /** @type {any} */ (
      execSync("NO_COLOR=1 bun audit --json", {
        cwd: ROOT,
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      })
    );
  } catch (err) {
    const e = /** @type {any} */ (err);
    // bun audit exits 1 when advisories exist but still prints JSON
    if (e?.stdout) {
      out = e.stdout;
    } else {
      throw new Error(
        `bun audit failed to run: ${e?.stderr ?? e?.message ?? String(err)}`,
      );
    }
  }
  const txt = typeof out === "string" ? out : String(out);
  const trimmed = txt.trim();
  if (trimmed === "") {
    throw new Error(
      "bun audit produced no output (tool failure, not zero advisories)",
    );
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("unexpected shape");
    }
    return parsed;
  } catch (err) {
    throw new Error(
      `failed to parse bun audit --json output: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * @param {string[]} argv
 * @returns {{ today: string; allowlistPath: string; lockPath: string; auditJsonPath?: string }}
 */
function parseArgs(argv) {
  let today = new Date().toISOString().slice(0, 10);
  let allowlistPath = ALLOWLIST_PATH;
  let lockPath = LOCK_PATH;
  let auditJsonPath;
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--today" && argv[i + 1]) {
      today = argv[++i];
    } else if (a === "--allowlist" && argv[i + 1]) {
      allowlistPath = argv[++i];
    } else if (a === "--lock" && argv[i + 1]) {
      lockPath = argv[++i];
    } else if (a === "--audit-json" && argv[i + 1]) {
      auditJsonPath = argv[++i];
    } else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: bun scripts/check-audit.mjs [--today YYYY-MM-DD] [--allowlist <path>] [--lock <path>] [--audit-json <path>]",
      );
      process.exit(0);
    }
  }
  return { today, allowlistPath, lockPath, auditJsonPath };
}

function main() {
  const opts = parseArgs(process.argv);

  // Allowlist
  if (!existsSync(opts.allowlistPath)) {
    console.error(`::error::allowlist file not found: ${opts.allowlistPath}`);
    process.exit(1);
  }
  let allowlist;
  try {
    allowlist = readJsonFile(opts.allowlistPath);
  } catch (err) {
    console.error(
      `::error::${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }

  // Lock
  if (!existsSync(opts.lockPath)) {
    console.error(`::error::bun.lock not found: ${opts.lockPath}`);
    process.exit(1);
  }
  let runtime;
  try {
    const lockTxt = readFileSync(opts.lockPath, "utf8");
    const lockObj = parseBunLock(lockTxt);
    runtime = computeRuntime(lockObj);
  } catch (err) {
    console.error(
      `::error::failed to compute runtime closure: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }

  // Audit JSON
  let auditObj;
  if (opts.auditJsonPath) {
    try {
      auditObj = readJsonFile(opts.auditJsonPath);
      if (
        !auditObj ||
        typeof auditObj !== "object" ||
        Array.isArray(auditObj)
      ) {
        throw new Error("audit JSON must be an object");
      }
    } catch (err) {
      console.error(
        `::error::failed to parse audit JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(1);
    }
  } else {
    try {
      auditObj = runBunAudit();
    } catch (err) {
      console.error(
        `::error::bun audit tool failure: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(1);
    }
  }

  const { failures, warnings } = checkAudit(
    auditObj,
    allowlist,
    runtime,
    opts.today,
  );

  for (const w of warnings) {
    console.log(`::warning::${w}`);
  }
  if (failures.length > 0) {
    for (const f of failures) {
      console.error(`::error::${f}`);
      console.log(`::error::${f}`);
    }
    console.log(
      `audit check failed: ${failures.length} failure(s), ${warnings.length} warning(s)`,
    );
    process.exit(1);
  }
  console.log(
    `audit check passed: 0 high/critical runtime, 0 unallowlisted docs/dev, ${warnings.length} warning(s)`,
  );
  process.exit(0);
}

if (process.argv[1] === import.meta.filename) {
  main();
}
