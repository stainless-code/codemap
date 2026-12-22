#!/usr/bin/env bun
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

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const ALLOWLIST_PATH = join(ROOT, ".github", "audit-allowlist.json");
const LOCK_PATH = join(ROOT, "bun.lock");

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

const CORE_ID = String.raw`(0|[1-9]\d{0,8})`;
const PRERELEASE_ID = String.raw`(0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)`;
const COMPARATOR_RE = new RegExp(
  String.raw`^(>=|<=|>|<|==|=)?${CORE_ID}(\.${CORE_ID}){0,2}(-${PRERELEASE_ID}(\.${PRERELEASE_ID})*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$`,
);

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * `>= 1.0.0` and `>=1.0.0` mean the same.
 * @param {string} range
 * @returns {string}
 */
function normalizeRange(range) {
  return range.trim().replace(/([<>=])\s+(?=\d)/g, "$1");
}

/**
 * @param {string} range
 * @returns {boolean}
 */
function isReadableRange(range) {
  return normalizeRange(range)
    .split("||")
    .every((branch) => {
      const tokens = branch.trim().split(/\s+/);
      return (
        branch.trim() === "*" || tokens.every((tok) => COMPARATOR_RE.test(tok))
      );
    });
}

/**
 * Fail-closed semver check: true means "treat as vulnerable".
 * Only a clean version proven outside a readable comparator range is safe.
 * Every `||` branch must be proven safe. Missing or unreadable ranges and
 * prerelease versions are never safe.
 * @param {unknown} version
 * @param {unknown} range
 * @returns {boolean}
 */
export function satisfies(version, range) {
  if (typeof version !== "string" || typeof range !== "string") return true;
  const v = version.trim();
  const r = normalizeRange(range);
  if (v === "" || !isReadableRange(r)) return true;
  if (v.includes("-") || v.includes("+")) return true;
  if (!/^\d{1,9}(\.\d{1,9}){2}$/.test(v)) return true;
  if (r.includes("||")) {
    return r.split("||").some((branch) => satisfies(v, branch));
  }
  try {
    return Bun.semver.satisfies(v, r);
  } catch {
    return true;
  }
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
  try {
    return Bun.JSONC.parse(text);
  } catch (err) {
    throw new Error(
      `failed to parse bun.lock: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Split a lock key into logical segments ("@scope/name" is one segment).
 * @param {string} key
 * @returns {string[]}
 */
function logicalSegments(key) {
  const parts = key.split("/");
  const segments = [];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].startsWith("@") && i + 1 < parts.length) {
      segments.push(`${parts[i]}/${parts[i + 1]}`);
      i++;
    } else {
      segments.push(parts[i]);
    }
  }
  return segments;
}

/**
 * Parent chain from longest to shortest: "a/b/c" -> ["a/b/c", "a/b", "a"].
 * @param {string} key
 * @returns {string[]}
 */
function parentChain(key) {
  const segments = logicalSegments(key);
  const chain = [];
  for (let n = segments.length; n >= 1; n--) {
    chain.push(segments.slice(0, n).join("/"));
  }
  return chain;
}

/**
 * @param {string} parentKey
 * @param {string} dep
 * @param {Record<string, unknown>} packages
 * @returns {string | null}
 */
function resolveDep(parentKey, dep, packages) {
  if (parentKey === "") {
    return dep in packages ? dep : null;
  }
  for (const parent of parentChain(parentKey)) {
    const nested = `${parent}/${dep}`;
    if (nested in packages) return nested;
  }
  return dep in packages ? dep : null;
}

/**
 * @param {string} spec
 * @returns {{ name: string; version: string }}
 */
function parseSpec(spec) {
  const at = spec.lastIndexOf("@");
  if (at <= 0) throw new Error(`unexpected bun.lock package spec "${spec}"`);
  const name = spec.slice(0, at);
  const version = spec.slice(at + 1);
  if (!name || !version)
    throw new Error(`unexpected bun.lock package spec "${spec}"`);
  return { name, version };
}

/**
 * @param {any} lockObj
 * @returns {{ packages: Set<string>; versions: Map<string, Set<string>> }}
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
  const rootWs = /** @type {Record<string, any>} */ (workspaces[""]);
  if (
    typeof rootWs !== "object" ||
    rootWs === null ||
    !("dependencies" in rootWs)
  ) {
    throw new Error("unexpected bun.lock shape: root dependencies missing");
  }

  /** @type {Record<string, unknown>} */
  const pkgMap = packages;
  /** @type {Set<string>} */
  const visitedKeys = new Set();
  /** @type {string[]} */
  const queue = [];
  /** @type {Set<string>} */
  const realPackages = new Set();
  /** @type {Map<string, Set<string>>} */
  const versions = new Map();
  /** @type {string[]} */
  const missing = [];

  /**
   * @param {string} key
   */
  const enqueue = (key) => {
    if (!visitedKeys.has(key)) {
      visitedKeys.add(key);
      queue.push(key);
    }
  };

  /**
   * @param {string} parentKey
   * @param {Record<string, unknown> | undefined} deps
   * @param {string} field
   * @param {string[]} optionalPeers
   */
  const follow = (parentKey, deps, field, optionalPeers) => {
    if (deps === undefined) return;
    if (!isPlainObject(deps)) {
      throw new Error(
        `unexpected bun.lock shape: ${field} of "${parentKey || "<root>"}" must be an object`,
      );
    }
    for (const dep of Object.keys(deps)) {
      const childKey = resolveDep(parentKey, dep, pkgMap);
      if (childKey) {
        enqueue(childKey);
      } else {
        const optional =
          field === "optionalDependencies" ||
          (field === "peerDependencies" && optionalPeers.includes(dep));
        if (!optional) {
          missing.push(`${parentKey || "<root>"} -> ${dep} (${field})`);
        }
      }
    }
  };

  // Root edges: dependencies, peerDependencies, optionalDependencies.
  // Root has no optionalPeers list, so a missing root peer fails closed.
  follow("", rootWs["dependencies"], "dependencies", []);
  follow("", rootWs["peerDependencies"], "peerDependencies", []);
  follow("", rootWs["optionalDependencies"], "optionalDependencies", []);

  while (queue.length > 0) {
    const key = /** @type {string} */ (queue.shift());
    const entry = pkgMap[key];
    if (!Array.isArray(entry) || typeof entry[0] !== "string") {
      throw new Error(
        `unexpected bun.lock shape: package "${key}" entry must be [spec, ...]`,
      );
    }
    const { name, version } = parseSpec(entry[0]);
    realPackages.add(name);
    if (!versions.has(name)) versions.set(name, new Set());
    /** @type {Set<string>} */ (versions.get(name)).add(version);
    const meta = entry[2];
    // Registry entries are [spec, registry, data, hash]. Others (git, folder,
    // workspace) keep their dependencies elsewhere, so reading on would miss them.
    if (typeof entry[1] !== "string" || !isPlainObject(meta)) {
      throw new Error(
        `unexpected bun.lock shape: package "${key}" is not a registry entry with data`,
      );
    }
    const optionalPeers = meta["optionalPeers"] ?? [];
    if (!Array.isArray(optionalPeers)) {
      throw new Error(
        `unexpected bun.lock shape: optionalPeers of "${key}" must be an array`,
      );
    }
    if (meta) {
      follow(key, meta["dependencies"], "dependencies", optionalPeers);
      follow(
        key,
        meta["optionalDependencies"],
        "optionalDependencies",
        optionalPeers,
      );
      follow(key, meta["peerDependencies"], "peerDependencies", optionalPeers);
    }
  }

  if (missing.length > 0) {
    throw new Error(
      `runtime dependencies missing from bun.lock: ${missing.join("; ")}`,
    );
  }
  return { packages: realPackages, versions };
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
 * @param {{ packages: Set<string>; versions: Map<string, Set<string>> } | Set<string> | undefined} runtime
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
  /** @type {Map<string, unknown> | undefined} */
  let runtimeVersions;
  if (runtime instanceof Set) {
    runtimePackages = runtime;
    runtimeVersions = undefined;
  } else if (runtime && typeof runtime === "object" && "packages" in runtime) {
    const r =
      /** @type {{ packages: Set<string>; versions: Map<string, unknown> }} */ (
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
      const sevRaw = a["severity"];
      if (typeof sevRaw !== "string" || sevRaw.trim() === "") {
        failures.push(
          `bun audit advisory for "${pkg}" missing severity (tool shape unexpected)`,
        );
        return { failures, warnings };
      }
      const sev = String(sevRaw).toLowerCase();
      if (sev === "info" || sev === "low" || sev === "moderate") continue;
      if (sev !== "high" && sev !== "critical") {
        failures.push(
          `bun audit advisory for "${pkg}" has unknown severity "${String(sevRaw)}" (expected low/moderate/high/critical)`,
        );
        return { failures, warnings };
      }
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
      // Determine if runtime: any reachable version that cannot be proven
      // outside the vulnerable range counts as runtime.
      let isRuntime = false;
      if (runtimeVersions) {
        const ver = runtimeVersions.get(pkg);
        if (ver != null) {
          /** @type {string[]} */
          const vs =
            ver instanceof Set
              ? [...ver].filter((v) => typeof v === "string")
              : Array.isArray(ver)
                ? ver.filter((v) => typeof v === "string")
                : typeof ver === "string"
                  ? [ver]
                  : [];
          if (vs.length === 0) {
            isRuntime = runtimePackages.has(pkg);
          } else {
            isRuntime = vs.some((v) => satisfies(v, vuln));
          }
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
        matched.add(ghsa.toLowerCase());
        if (allowEntry.package !== pkg) {
          failures.push(
            `high/critical ${sev} ${ghsa} for ${pkg} not allowlisted for this package (allowlist covers ${allowEntry.package})`,
          );
        } else if (!isReadableRange(vuln)) {
          failures.push(
            `high/critical ${sev} ${ghsa} for ${pkg} has a missing or unreadable version range "${vuln}", so the allowlist cannot accept it`,
          );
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
 * The report from a finished `bun audit --json`. Only exit 0 (clean) and exit 1
 * (advisories found) are results; anything else is a tool failure.
 * @param {{ status: number | null; signal: string | null; stdout: string; stderr?: string; error?: Error }} run
 * @returns {Record<string, unknown>}
 */
export function parseAuditRun(run) {
  if (run.error || run.signal || (run.status !== 0 && run.status !== 1)) {
    throw new Error(
      `bun audit failed (exit ${run.status}, signal ${run.signal}): ${run.error?.message ?? run.stderr ?? ""}`,
    );
  }
  const text = (run.stdout ?? "").trim();
  if (text === "") {
    throw new Error(`bun audit produced no output: ${run.stderr ?? ""}`);
  }
  let report;
  try {
    report = JSON.parse(text);
    if (!isPlainObject(report)) throw new Error("expected an object");
  } catch (err) {
    throw new Error(
      `failed to parse bun audit --json output: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const listed = Object.values(report).some(
    (list) => !Array.isArray(list) || list.length > 0,
  );
  if (run.status === 1 && !listed) {
    throw new Error("bun audit exited 1 but reported no advisories");
  }
  return report;
}

/**
 * @returns {Record<string, unknown>}
 */
function runBunAudit() {
  return parseAuditRun(
    spawnSync("bun", ["audit", "--json"], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1" },
      maxBuffer: 10 * 1024 * 1024,
    }),
  );
}

/**
 * @param {string} message
 * @returns {never}
 */
function exitWithError(message) {
  console.error(`::error::${message}`);
  process.exit(1);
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
    } else if (a === "--lock" || a === "--audit-json") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) exitWithError(`${a} needs a value`);
      if (a === "--lock") lockPath = value;
      else auditJsonPath = value;
    } else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: bun scripts/check-audit.mjs [--today YYYY-MM-DD] [--allowlist <path>] [--lock <path>] [--audit-json <path>]",
      );
      process.exit(0);
    }
  }
  if (auditJsonPath === undefined && resolve(lockPath) !== LOCK_PATH) {
    exitWithError(
      "--lock needs --audit-json for another file: the live audit reads this project's bun.lock",
    );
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
