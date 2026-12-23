import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/**
 * Loads a package at its first use. Every command loads the modules that parse,
 * resolve, glob and watch, but a lookup on a fresh index does none of that, and
 * loading these packages would take it longer than its answer.
 */
function lazy<T>(name: string): () => T {
  let loaded: T | undefined;
  return () => (loaded ??= require(name) as T);
}

export const chokidar = lazy<typeof import("chokidar")>("chokidar");
export const lightningcss = lazy<typeof import("lightningcss")>("lightningcss");
export const oxcParser = lazy<typeof import("oxc-parser")>("oxc-parser");
export const oxcResolver = lazy<typeof import("oxc-resolver")>("oxc-resolver");
export const tinyglobby = lazy<typeof import("tinyglobby")>("tinyglobby");
