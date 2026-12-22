import { extname } from "node:path";

import { ResolverFactory } from "oxc-resolver";

import type { ImportKind, ImportRow, DependencyRow } from "./db";
import { createDiskSpelling } from "./disk-spelling";
import type { DiskSpelling } from "./disk-spelling";
import {
  canonicalFsPath,
  projectRelativePathFromResolved,
} from "./path-containment";

let _projectRoot: string | null = null;
type ImporterKind = "typescript" | "javascript" | "css";
type ResolverCache = Partial<
  Record<`${ImporterKind}:${ImportKind}`, ResolverFactory>
>;
let runtimeResolver: ModuleResolver | null = null;

/**
 * TypeScript sources import siblings by their emitted name (`./a.js` for
 * `a.ts`), so TS importers try the TS extensions first. A JavaScript importer
 * means the file it names: when `worker.js` and `worker.ts` both exist, Node
 * loads `worker.js`, so JS importers keep the literal extension first.
 */
const EXTENSION_ALIAS: Record<ImporterKind, Record<string, string[]>> = {
  typescript: {
    ".js": [".ts", ".tsx", ".js"],
    ".mjs": [".mts", ".mjs"],
    ".cjs": [".cts", ".cjs"],
  },
  javascript: {
    ".js": [".js", ".ts", ".tsx"],
    ".mjs": [".mjs", ".mts"],
    ".cjs": [".cjs", ".cts"],
  },
  css: {},
};

const JS_IMPORTER_EXTENSIONS = new Set([".js", ".jsx", ".mjs", ".cjs"]);

/** `true` when CSS rules, not module rules, apply to the file's imports. */
export function isStylesheet(filePath: string): boolean {
  return extname(filePath).toLowerCase() === ".css";
}

/**
 * CSS reads `a.css` as `./a.css`. A name without a `.css` file, or with a
 * scope, belongs to a package, and a colon before the file name to a URL.
 */
function isCssFileSpecifier(source: string): boolean {
  return /^(?:\.\.?\/|[^@/#~:][^:]*\.css(?:[?#]|$))/i.test(source);
}

/** Which rules a file's own imports are resolved with. */
export function importerKind(absoluteFilePath: string): ImporterKind {
  if (isStylesheet(absoluteFilePath)) return "css";
  return JS_IMPORTER_EXTENSIONS.has(extname(absoluteFilePath).toLowerCase())
    ? "javascript"
    : "typescript";
}

/**
 * Wire oxc-resolver to the project root and optional `tsconfig.json`.
 * Call after `initCodemap()` (CLI and `createCodemap` do this for you).
 */
export function configureResolver(
  projectRoot: string,
  tsconfigPath: string | null,
): void {
  if (_projectRoot !== null) {
    const current = _projectRoot;
    const next = canonicalFsPath(projectRoot);
    if (current !== next) {
      throw new Error(
        `Codemap: cannot switch resolver root from ${current} to ${next} in the same process`,
      );
    }
  }
  _projectRoot = canonicalFsPath(projectRoot);
  runtimeResolver = createModuleResolver(_projectRoot, tsconfigPath);
}

/** Maintainer test helper — clears resolver singleton between test cases. */
export function resetResolverForTest(): void {
  _projectRoot = null;
  runtimeResolver = null;
}

function unconfiguredResolver(): never {
  throw new Error(
    "Codemap: configureResolver() must run before resolving imports",
  );
}

const unconfiguredModuleResolver: ModuleResolver = {
  resolveImports: unconfiguredResolver,
  resolveModuleSpecifier: unconfiguredResolver,
  createLocalModuleResolver: unconfiguredResolver,
  refreshModuleResolution: () => {},
  syncResolverInputs: () => {},
};

export function getRuntimeModuleResolver(): ModuleResolver {
  return runtimeResolver ?? unconfiguredModuleResolver;
}

export function resolveModuleSpecifier(
  absoluteFilePath: string,
  source: string,
): string | null {
  return getRuntimeModuleResolver().resolveModuleSpecifier(
    absoluteFilePath,
    source,
  );
}

function resolverOptions(
  kind: ImporterKind,
  importKind: ImportKind,
  tsconfigPath: string | null,
): NonNullable<ConstructorParameters<typeof ResolverFactory>[0]> {
  if (kind === "css") {
    return {
      extensions: [],
      mainFiles: [],
      mainFields: [],
      exportsFields: [],
      importsFields: [],
      modules: [],
      preferRelative: true,
    };
  }
  const options: NonNullable<ConstructorParameters<typeof ResolverFactory>[0]> =
    {
      conditionNames: ["node", importKind],
      extensions: [
        ".ts",
        ".tsx",
        ".mts",
        ".cts",
        ".js",
        ".jsx",
        ".mjs",
        ".cjs",
        ".json",
        ".css",
      ],
      extensionAlias: EXTENSION_ALIAS[kind],
      mainFields: importKind === "require" ? ["main"] : ["module", "main"],
    };
  if (tsconfigPath) {
    options.tsconfig = { configFile: tsconfigPath };
  }
  return options;
}

function resolveSpecifier(
  root: string,
  spell: DiskSpelling,
  resolver: ResolverFactory,
  absoluteFilePath: string,
  source: string,
): string | null {
  if (isStylesheet(absoluteFilePath) && !isCssFileSpecifier(source)) {
    return null;
  }
  try {
    const result = resolver.resolveFileSync(absoluteFilePath, source);
    if (!result.path) return null;
    const relResolved = projectRelativePathFromResolved(root, result.path);
    return relResolved && spell(relResolved);
  } catch {
    return null;
  }
}

export type ModuleResolver = ReturnType<typeof createModuleResolver>;

/** A resolver and its filesystem caches for one project. */
export function createModuleResolver(
  projectRoot: string,
  tsconfigPath: string | null,
) {
  const root = canonicalFsPath(projectRoot);
  const resolvers: ResolverCache = {};
  let diskSpelling: { spell?: DiskSpelling } | undefined;

  /** An import can name a file in another case than the disk does. */
  function spell(path: string): string {
    if (/(?:^|\/)node_modules\//.test(path)) return path;
    diskSpelling ??= { spell: createDiskSpelling(root) };
    return diskSpelling.spell?.(path) ?? path;
  }
  /** Fingerprint of the resolver inputs the cached factories were built from. */
  let inputsFingerprint: string | null = null;

  function getResolver(
    kind: ImporterKind,
    importKind: ImportKind = "import",
  ): ResolverFactory {
    return (resolvers[`${kind}:${importKind}`] ??= new ResolverFactory(
      resolverOptions(kind, importKind, tsconfigPath),
    ));
  }

  /**
   * Resolve static imports, mutating each row's `resolved_path`, and collect `dependencies`
   * edges only when the target path is in `indexedPaths` (project files).
   */
  function resolveImports(
    absoluteFilePath: string,
    imports: ImportRow[],
    indexedPaths: Set<string>,
  ): DependencyRow[] {
    const kind = importerKind(absoluteFilePath);
    const deps: DependencyRow[] = [];

    for (const imp of imports) {
      if (kind === "css" && !isCssFileSpecifier(imp.source)) continue;
      const resolver = getResolver(kind, imp.kind ?? "import");
      try {
        const result = resolver.resolveFileSync(absoluteFilePath, imp.source);
        if (result.path) {
          const requested = projectRelativePathFromResolved(root, result.path);
          if (requested === null) continue;
          const relResolved = spell(requested);

          imp.resolved_path = relResolved;

          // Only track dependencies to files within our indexed set
          if (indexedPaths.has(relResolved)) {
            deps.push({ from_path: imp.file_path, to_path: relResolved });
          }
        }
      } catch {
        // External package or unresolvable — leave resolved_path as null
      }
    }

    return deps;
  }

  /** Resolve a string module specifier from `absoluteFilePath`; null when external/unresolvable. */
  function resolveModuleSpecifier(
    absoluteFilePath: string,
    source: string,
  ): string | null {
    return resolveSpecifier(
      root,
      spell,
      getResolver(importerKind(absoluteFilePath)),
      absoluteFilePath,
      source,
    );
  }

  /**
   * Drop cached resolvers so the next lookup re-reads the tsconfig (and every
   * file it `extends`) plus the project `package.json` maps from disk.
   *
   * `clearCache()` empties the resolver's lookup caches only, and whether it
   * reloads config contents is undocumented. A full rebuild runs because the
   * extraction fingerprint — which covers resolver inputs — changed, so each
   * factory is rebuilt from those contents: a persisted `resolved_path` must
   * describe what the new fingerprint was computed from. Local resolvers from
   * {@link createLocalModuleResolver} belong to a single run and are not kept.
   */
  function refreshModuleResolution(): void {
    diskSpelling = undefined;
    for (const key of Object.keys(resolvers) as (keyof ResolverCache)[]) {
      delete resolvers[key];
    }
  }

  /**
   * Rebuild the cached factories when `fingerprint` differs from the one they
   * were built from. A long-running process (watch, MCP, HTTP) keeps its
   * resolvers across runs: another process may have changed the tsconfig or a
   * `package.json` and rebuilt the index, after which this process's own
   * fingerprint check looks current. Its factories would then resolve with the
   * old config and persist stale `resolved_path` values.
   *
   * Callers pass the snapshot {@link computeResolverInputFingerprint} returns
   * for the run, so the factories and the fingerprint persisted by that run
   * describe the same inputs.
   */
  function syncResolverInputs(fingerprint: string): void {
    if (inputsFingerprint === fingerprint) return;
    inputsFingerprint = fingerprint;
    refreshModuleResolution();
  }

  /** Resolve local imports without searching node_modules. */
  function createLocalModuleResolver() {
    const local: ResolverCache = {};
    return (
      absoluteFilePath: string,
      source: string,
      importKind: ImportKind,
    ) => {
      const kind = importerKind(absoluteFilePath);
      const resolver = (local[`${kind}:${importKind}`] ??= new ResolverFactory({
        ...resolverOptions(kind, importKind, tsconfigPath),
        modules: [],
      }));
      return resolveSpecifier(root, spell, resolver, absoluteFilePath, source);
    };
  }

  return {
    resolveImports,
    resolveModuleSpecifier,
    refreshModuleResolution,
    syncResolverInputs,
    createLocalModuleResolver,
  };
}
