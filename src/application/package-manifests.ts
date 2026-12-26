import { readFileSync } from "node:fs";
import { join, posix } from "node:path";

export interface Manifest {
  path: string;
  text: string;
  fields: Record<string, unknown>;
}

export function isManifest(path: string): boolean {
  return posix.basename(path) === "package.json";
}

export type ManifestReader = (path: string) => Manifest | undefined;

export function createManifestReader(root: string): ManifestReader {
  const known = new Map<string, Manifest | undefined>();
  return (path) => {
    if (!known.has(path)) known.set(path, readManifest(root, path));
    return known.get(path);
  };
}

function readManifest(root: string, path: string): Manifest | undefined {
  try {
    const text = readFileSync(join(root, path), "utf8").replace(/^\uFEFF/, "");
    const fields: unknown = JSON.parse(text);
    return isRecord(fields) ? { path, text, fields } : undefined;
  } catch {
    return undefined;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
