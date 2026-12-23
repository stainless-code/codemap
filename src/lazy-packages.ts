import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/**
 * The installation is broken, not the file at hand. Code that goes on after a
 * file it can't read must let this error through: otherwise every file counts
 * as broken, and an index without symbols as up to date.
 */
export class PackageLoadError extends Error {
  override name = "PackageLoadError";
}

/**
 * Loads a package at its first use. Every command loads the modules that parse,
 * resolve, glob and watch, but a lookup on a fresh index does none of that, and
 * loading these packages would take it longer than its answer.
 */
function lazy<T>(name: string): () => T {
  let loaded: T | undefined;
  return () => {
    try {
      return (loaded ??= require(name) as T);
    } catch (error) {
      // The lines after the first one name the files that asked for it.
      const [reason] = String(error).split("\n");
      throw new PackageLoadError(
        `Could not load the package "${name}". Install codemap again. (${reason})`,
        { cause: error },
      );
    }
  };
}

export const chokidar = lazy<typeof import("chokidar")>("chokidar");
export const lightningcss = lazy<typeof import("lightningcss")>("lightningcss");
export const oxcParser = lazy<typeof import("oxc-parser")>("oxc-parser");
export const oxcResolver = lazy<typeof import("oxc-resolver")>("oxc-resolver");
export const tinyglobby = lazy<typeof import("tinyglobby")>("tinyglobby");
