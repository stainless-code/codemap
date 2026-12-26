import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type { Dirent } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

import { canonicalFsPath } from "../path-containment";
import type { PathRemap } from "../path-containment";
import { findGitTop, projectRepoPrefix } from "../repo-paths";
import type { CommitArchive } from "./index-engine";

export function readEntries(dir: string): Dirent[] | undefined {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
}

export function projectPrefixSegments(projectRoot: string): string[] {
  const prefix = projectRepoPrefix(projectRoot);
  return prefix === "" ? [] : prefix.split("/");
}

function chainLevelSegments(segments: string[]): string[][] {
  const levels: string[][] = [];
  for (let depth = 0; depth <= segments.length; depth++) {
    levels.push(segments.slice(0, depth));
  }
  return levels;
}

interface FolderScan {
  dir: string;
  segments: string[];
  manifests: string[];
}

function walkFolders(rootDir: string): FolderScan[] {
  const scans: FolderScan[] = [];
  const stack: Array<[string, string[]]> = [[rootDir, []]];
  while (stack.length > 0) {
    const [dir, rel] = stack.pop()!;
    const entries = readEntries(dir);
    if (entries === undefined) continue;
    const manifests: string[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".codemap") {
          continue;
        }
        stack.push([join(dir, entry.name), [...rel, entry.name]]);
      } else if (
        entry.isFile() &&
        (entry.name === "package.json" || entry.name === "tsconfig.json")
      ) {
        manifests.push(entry.name);
      }
    }
    scans.push({ dir, segments: rel, manifests });
  }
  return scans;
}

function packageNameAt(dir: string): string | undefined {
  let parsed: { name?: unknown };
  try {
    parsed = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
      name?: unknown;
    };
  } catch {
    return undefined;
  }
  return typeof parsed.name === "string" && parsed.name !== ""
    ? parsed.name
    : undefined;
}

export interface SnapshotScan {
  levelSegments: string[][];
  manifestIndex: Map<string, string>;
}

export function scanSnapshot(
  rootDir: string,
  projectRoot: string,
): SnapshotScan {
  const folders = walkFolders(rootDir);
  const byKey = new Map<string, string[]>();
  const add = (segments: string[]) => byKey.set(segments.join("/"), segments);
  for (const segments of chainLevelSegments(
    projectPrefixSegments(projectRoot),
  )) {
    add(segments);
  }
  for (const folder of folders) {
    if (folder.manifests.length > 0) add(folder.segments);
  }
  const levelSegments = [...byKey.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, segments]) => segments);

  const byName = new Map<string, string | undefined>();
  for (const folder of folders) {
    if (!folder.manifests.includes("package.json")) continue;
    const name = packageNameAt(folder.dir);
    if (name === undefined) continue;
    const relDir = folder.segments.join("/");
    const seen = byName.get(name);
    byName.set(
      name,
      seen === undefined || seen === relDir ? relDir : undefined,
    );
  }
  const manifestIndex = new Map<string, string>();
  for (const [name, relDir] of byName) {
    if (relDir !== undefined) manifestIndex.set(name, relDir);
  }
  return { levelSegments, manifestIndex };
}

export function mirrorLevelSegments(
  rootDir: string,
  projectRoot: string,
): string[][] {
  return scanSnapshot(rootDir, projectRoot).levelSegments;
}

interface MirrorEntry {
  name: string;
  linkTarget: string;
}

export interface MirrorLevel {
  segments: string[];
  entries: MirrorEntry[];
}

function readLinkTarget(absPath: string): string {
  try {
    return readlinkSync(absPath).split("\\").join("/");
  } catch {
    return "";
  }
}

function mirrorEntry(
  absPath: string,
  name: string,
  isLink: boolean,
): MirrorEntry {
  return { name, linkTarget: isLink ? readLinkTarget(absPath) : "" };
}

export function planMirrorLevels(
  top: string,
  levelSegsList: string[][],
): MirrorLevel[] {
  const levels: MirrorLevel[] = [];
  const byName = (a: { name: string }, b: { name: string }) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  for (const levelSegments of levelSegsList) {
    const modulesDir = join(top, ...levelSegments, "node_modules");
    const dirents = readEntries(modulesDir);
    if (dirents === undefined) continue;
    const level: MirrorLevel = { segments: levelSegments, entries: [] };
    for (const dirent of [...dirents].sort(byName)) {
      const name = dirent.name;
      if (name.startsWith(".")) continue;
      if (name.startsWith("@")) {
        const sub = readEntries(join(modulesDir, name));
        if (sub === undefined) continue;
        for (const subDirent of [...sub].sort(byName)) {
          if (subDirent.name.startsWith(".")) continue;
          level.entries.push(
            mirrorEntry(
              join(modulesDir, name, subDirent.name),
              `${name}/${subDirent.name}`,
              subDirent.isSymbolicLink(),
            ),
          );
        }
      } else {
        level.entries.push(
          mirrorEntry(join(modulesDir, name), name, dirent.isSymbolicLink()),
        );
      }
    }
    levels.push(level);
  }
  return levels;
}

export function mirrorStampForLevels(
  levelSegsList: string[][],
  levels: MirrorLevel[],
): string {
  const signature = [
    levelSegsList.map((segments) => segments.join("/")),
    levels.map((level) => [
      level.segments.join("/"),
      level.entries.map((entry) => [entry.name, entry.linkTarget]),
    ]),
  ];
  return createHash("sha256")
    .update(JSON.stringify(signature))
    .digest("hex")
    .slice(0, 16);
}

const MIRROR_STAMP_REL = join(".codemap", "audit-links.json");

function writeTextOrIgnore(path: string, content: string): void {
  try {
    writeFileSync(path, content);
  } catch {}
}

export function writeMirrorStamp(
  entryRoot: string,
  levelSegsList: string[][],
  stamp: string,
): void {
  const path = join(entryRoot, MIRROR_STAMP_REL);
  mkdirSync(dirname(path), { recursive: true });
  writeTextOrIgnore(
    path,
    JSON.stringify({
      levels: levelSegsList.map((segments) => segments.join("/")),
      stamp,
    }),
  );
}

function readMirrorStamp(entryRoot: string):
  | {
      levels?: unknown;
      stamp?: unknown;
    }
  | undefined {
  try {
    return JSON.parse(
      readFileSync(join(entryRoot, MIRROR_STAMP_REL), "utf8"),
    ) as { levels?: unknown; stamp?: unknown };
  } catch {
    return undefined;
  }
}

export function mirrorStampMatches(
  entryRoot: string,
  projectRoot: string,
): boolean {
  const parsed = readMirrorStamp(entryRoot);
  if (parsed === undefined) return false;
  if (!Array.isArray(parsed.levels) || typeof parsed.stamp !== "string") {
    return false;
  }
  const levelSegsList: string[][] = [];
  for (const level of parsed.levels) {
    if (typeof level !== "string") return false;
    levelSegsList.push(level === "" ? [] : level.split("/"));
  }
  const top = findGitTop(projectRoot);
  if (top === undefined) return false;
  return (
    parsed.stamp ===
    mirrorStampForLevels(levelSegsList, planMirrorLevels(top, levelSegsList))
  );
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

function makeLink(target: string, dest: string): void {
  symlinkSync(target, dest, process.platform === "win32" ? "junction" : "dir");
}

export function findArchive(
  projectRoot: string,
  archivedProject: string,
): CommitArchive {
  const segments = projectPrefixSegments(projectRoot);
  const up = segments.map(() => "..");
  return {
    repositoryTop: canonicalFsPath(join(projectRoot, ...up)),
    archiveTop: canonicalFsPath(join(archivedProject, ...up)),
  };
}

export function mirrorRemaps(
  headProjectRoot: string,
  { repositoryTop, archiveTop }: CommitArchive,
): PathRemap[] {
  const remaps: PathRemap[] = [];
  for (const levelSegments of mirrorLevelSegments(
    archiveTop,
    headProjectRoot,
  )) {
    const headModules = join(repositoryTop, ...levelSegments, "node_modules");
    if (!existsSync(headModules)) continue;
    remaps.push({
      from: canonicalFsPath(headModules),
      to: join(archiveTop, ...levelSegments, "node_modules"),
    });
  }
  return remaps;
}

function realPathOrUndefined(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

interface ClassifiedEntry {
  entry: MirrorEntry;
  real: string | undefined;
  inRepoRel: string | undefined;
}

function classifyEntry(
  entry: MirrorEntry,
  wtModules: string,
  top: string,
): ClassifiedEntry {
  const wtEntry = join(wtModules, ...entry.name.split("/"));
  const real = entry.linkTarget !== "" ? realPathOrUndefined(wtEntry) : wtEntry;
  const rel =
    real !== undefined && isInside(top, real) ? relative(top, real) : undefined;
  const inRepoRel =
    rel !== undefined && !rel.split(/[\\/]/).includes("node_modules")
      ? rel
      : undefined;
  return { entry, real, inRepoRel };
}

export function materializeMirrors(
  extractRoot: string,
  top: string,
  levels: MirrorLevel[],
  manifestIndex: Map<string, string>,
): string | null {
  for (const level of levels) {
    const wtModules = join(top, ...level.segments, "node_modules");
    const exModules = join(extractRoot, ...level.segments, "node_modules");
    if (existsSync(exModules)) continue;
    const classified = level.entries.map((entry) =>
      classifyEntry(entry, wtModules, top),
    );
    try {
      if (!classified.some((c) => c.inRepoRel !== undefined)) {
        mkdirSync(dirname(exModules), { recursive: true });
        makeLink(wtModules, exModules);
        continue;
      }
      mkdirSync(exModules, { recursive: true });
      for (const c of classified) {
        const dest = join(exModules, ...c.entry.name.split("/"));
        let target: string | undefined;
        if (c.inRepoRel !== undefined) {
          const exTarget = join(extractRoot, ...c.inRepoRel.split(/[\\/]/));
          if (existsSync(exTarget)) {
            target = exTarget;
          } else {
            const baseRel = manifestIndex.get(c.entry.name);
            if (baseRel !== undefined) {
              target =
                baseRel === ""
                  ? extractRoot
                  : join(extractRoot, ...baseRel.split("/"));
            }
          }
        } else if (c.real !== undefined) {
          target = c.real;
        }
        if (target === undefined) continue;
        try {
          mkdirSync(dirname(dest), { recursive: true });
          makeLink(target, dest);
        } catch (error) {
          return `codemap audit: cannot link "${c.entry.name}" into the base snapshot (${error instanceof Error ? error.message : String(error)}).`;
        }
      }
    } catch (error) {
      return `codemap audit: cannot link node_modules into the base snapshot (${error instanceof Error ? error.message : String(error)}).`;
    }
  }
  return null;
}
