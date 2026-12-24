import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, posix } from "node:path";

import { PATH_COLUMNS } from "./git-changed";
import { globSync } from "./glob-sync";

export const GROUP_BY_MODES = ["owner", "directory", "package"] as const;
export type GroupByMode = (typeof GROUP_BY_MODES)[number];

export function isGroupByMode(value: string): value is GroupByMode {
  return (GROUP_BY_MODES as readonly string[]).includes(value);
}

export type Bucketizer = (path: string) => string | undefined;

export interface GroupedRow {
  key: string;
  count: number;
  rows: unknown[];
}

const NO_PATH_KEY = "<unknown>";

export function groupRowsBy(
  rows: unknown[],
  bucketize: Bucketizer,
  noBucketLabel = "<no-owner>",
): GroupedRow[] {
  const buckets = new Map<string, unknown[]>();
  for (const row of rows) {
    const path = pickPath(row);
    let key: string;
    if (path === undefined) {
      key = NO_PATH_KEY;
    } else {
      key = bucketize(path) ?? noBucketLabel;
    }
    const list = buckets.get(key);
    if (list === undefined) {
      buckets.set(key, [row]);
    } else {
      list.push(row);
    }
  }

  return [...buckets.entries()]
    .map(([key, list]) => ({ key, count: list.length, rows: list }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

function pickPath(row: unknown): string | undefined {
  if (typeof row !== "object" || row === null) return undefined;
  const obj = row as Record<string, unknown>;
  for (const col of PATH_COLUMNS) {
    const v = obj[col];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

export function firstDirectory(path: string): string {
  const idx = path.indexOf("/");
  return idx === -1 ? path : path.slice(0, idx);
}

interface OwnerRule {
  pattern: string;
  regex: RegExp;
  owners: string[];
}

// Searches `.github/CODEOWNERS`, `CODEOWNERS`, then `docs/CODEOWNERS`.
export function loadCodeowners(root: string): Bucketizer | null {
  const candidates = [
    join(root, ".github", "CODEOWNERS"),
    join(root, "CODEOWNERS"),
    join(root, "docs", "CODEOWNERS"),
  ];
  let body: string | undefined;
  for (const path of candidates) {
    if (existsSync(path)) {
      body = readFileSync(path, "utf-8");
      break;
    }
  }
  if (body === undefined) return null;

  const rules = parseCodeowners(body);
  return (path: string) => {
    // GitHub semantics: last matching rule wins.
    for (let i = rules.length - 1; i >= 0; i--) {
      const r = rules[i]!;
      if (r.regex.test(path)) return r.owners[0];
    }
    return undefined;
  };
}

function parseCodeowners(body: string): OwnerRule[] {
  const out: OwnerRule[] = [];
  for (const raw of body.split("\n")) {
    const line = raw.replace(/#.*$/, "").trim();
    if (line === "") continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const pattern = parts[0]!;
    const owners = parts.slice(1).filter(Boolean);
    if (owners.length === 0) continue;
    out.push({ pattern, regex: codeownersGlobToRegex(pattern), owners });
  }
  return out;
}

/** External: [CODEOWNERS syntax](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners#codeowners-syntax). */
export function codeownersGlobToRegex(pattern: string): RegExp {
  let p = pattern;
  const anchored = p.startsWith("/");
  if (anchored) p = p.slice(1);
  const dirMatch = p.endsWith("/");
  if (dirMatch) p = p.slice(0, -1);

  // Sentinel-swap order: handle multi-char tokens before single `*` so the
  // single-`*` pass doesn't double-replace inside `**`.
  const re = p
    .replace(/[.+^$()|{}[\]\\?]/g, (c) => `\\${c}`)
    .replace(/\*\*\//g, "::DSTAR_SLASH::")
    .replace(/\/\*\*/g, "::SLASH_DSTAR::")
    .replace(/\*\*/g, "::DSTAR::")
    .replace(/\*/g, "[^/]*")
    .replace(/::DSTAR_SLASH::/g, "(?:[^/]+/)*")
    .replace(/::SLASH_DSTAR::/g, "(?:/.*)?")
    .replace(/::DSTAR::/g, ".*");

  const prefix = anchored ? "^" : "(?:^|.*/)";
  const suffix = dirMatch ? "(?:/.*)?$" : "$";
  return new RegExp(prefix + re + suffix);
}

export function discoverWorkspaceRoots(root: string): string[] {
  const out = new Set<string>();
  const excluded = new Set<string>();
  for (const pattern of [
    ...readManifestPatterns(root),
    ...readPnpmPatterns(root),
  ]) {
    const isExcluded = pattern.startsWith("!");
    for (const dir of expandWorkspaceGlob(root, pattern.replace(/^!/, ""))) {
      (isExcluded ? excluded : out).add(dir);
    }
  }
  return [...out]
    .filter((dir) => !excluded.has(dir))
    .sort((a, b) => b.length - a.length);
}

function readManifestPatterns(root: string): string[] {
  try {
    const { workspaces } = JSON.parse(
      readFileSync(join(root, "package.json"), "utf-8"),
    ) as { workspaces?: unknown[] | { packages?: unknown[] } };
    const patterns = Array.isArray(workspaces)
      ? workspaces
      : workspaces?.packages;
    return Array.isArray(patterns)
      ? patterns.filter((pattern) => typeof pattern === "string")
      : [];
  } catch {
    return [];
  }
}

export function readPnpmPatterns(root: string): string[] {
  try {
    return parsePnpmPackages(
      readFileSync(join(root, "pnpm-workspace.yaml"), "utf-8"),
    );
  } catch {
    return [];
  }
}

// Handles `- "pkg/*"` and `- pkg/*` shapes only; that's the documented pnpm format.
function stripInlineYamlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === "#") return line.slice(0, i);
  }
  return line;
}

function parsePnpmPackages(body: string): string[] {
  const out: string[] = [];
  let inPackages = false;
  for (const raw of body.split("\n")) {
    const line = stripInlineYamlComment(raw);
    if (/^packages:\s*$/.test(line)) {
      inPackages = true;
      continue;
    }
    if (inPackages) {
      const m = /^\s*-\s*['"]?([^'"\n]+?)['"]?\s*$/.exec(line);
      if (m) {
        out.push(m[1]!.trim());
        continue;
      }
      if (/^\S/.test(line)) inPackages = false;
    }
  }
  return out;
}

// Wildcards elsewhere than in a trailing `/*` only find folders with a manifest.
function expandWorkspaceGlob(root: string, text: string): string[] {
  const pattern = text.replace(/^\.\//, "").replace(/\/+$/, "");
  if (/[*?[{]/.test(pattern.replace(/\/\*$/, ""))) {
    return globSync(`${pattern}/package.json`, root, {
      ignore: ["**/node_modules/**"],
    }).map((path) => posix.dirname(path));
  }
  if (pattern.endsWith("/*")) {
    const base = pattern.slice(0, -2);
    const baseAbs = join(root, base);
    if (!existsSync(baseAbs)) return [];
    try {
      return readdirSync(baseAbs)
        .filter((name) => {
          const abs = join(baseAbs, name);
          try {
            return statSync(abs).isDirectory();
          } catch {
            return false;
          }
        })
        .map((name) => `${base}/${name}`);
    } catch {
      return [];
    }
  }
  return existsSync(join(root, pattern)) ? [pattern] : [];
}

// Bucketize a path to its workspace dir (longest matching prefix).
export function makePackageBucketizer(workspaceRoots: string[]): Bucketizer {
  const roots = [...workspaceRoots].sort((a, b) => b.length - a.length);
  return (path: string) => {
    for (const r of roots) {
      if (path === r || path.startsWith(`${r}/`)) return r;
    }
    return "<root>";
  };
}
