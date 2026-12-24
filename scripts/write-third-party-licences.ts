#!/usr/bin/env bun
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import tsdownConfig from "../tsdown.config";

const REPO_ROOT = resolve(import.meta.dirname, "..");

export function bundledPackageNames(): string[] {
  const alwaysBundle = tsdownConfig.deps?.alwaysBundle;
  const entries =
    alwaysBundle === undefined
      ? []
      : Array.isArray(alwaysBundle)
        ? alwaysBundle
        : [alwaysBundle];
  return entries.map((entry) => {
    if (typeof entry !== "string") {
      throw new Error(
        "write-third-party-licences: only string alwaysBundle entries are supported",
      );
    }
    return entry;
  });
}

export function writeThirdPartyLicences(root: string): string[] {
  const written: string[] = [];
  for (const name of bundledPackageNames()) {
    const packageDir = join(root, "node_modules", name);
    const licenceFile = readdirSync(packageDir).find((entry) =>
      /^licen[cs]e/i.test(entry),
    );
    if (licenceFile === undefined) {
      throw new Error(
        `write-third-party-licences: no licence file found for bundled package "${name}"`,
      );
    }
    const target = join(
      root,
      "dist",
      "third-party-licenses",
      `${name.replace(/\//g, "-")}.txt`,
    );
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, readFileSync(join(packageDir, licenceFile)));
    written.push(target);
  }
  return written;
}

if (import.meta.main) {
  writeThirdPartyLicences(REPO_ROOT);
}
