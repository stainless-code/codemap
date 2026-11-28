import { extname } from "node:path";

import { ResolverFactory } from "oxc-resolver";

import type { ImportRow, DependencyRow } from "./db";
import {
  canonicalFsPath,
  projectRelativePathFromResolved,
} from "./path-containment";
import { isRuntimeSwapActive } from "./runtime-swap";

let _projectRoot: string | null = null;
let _tsconfigPath: string | null = null;
type ImporterKind = "typescript" | "javascript";
/** ESM `import` vs CommonJS `require()`: selects the package `exports` condition. */
type ImportKind = "import" | "require";
let _resolvers: Partial<
  Record<`${ImporterKind}:${ImportKind}`, ResolverFactory>
> = {};

export interface ResolvableImport extends ImportRow {
  /** Omitted for ESM. Used before the import row is persisted. */
  kind?: "require";
}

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
};

const JS_IMPORTER_EXTENSIONS = new Set([".js", ".jsx", ".mjs", ".cjs"]);

function importerKind(absoluteFilePath: string): ImporterKind {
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
  if (_projectRoot !== null && !isRuntimeSwapActive()) {
    const current = _projectRoot;
    const next = canonicalFsPath(projectRoot);
    if (current !== next) {
      throw new Error(
        `Codemap: cannot switch resolver root from ${current} to ${next} in the same process`,
      );
    }
  }
  _projectRoot = canonicalFsPath(projectRoot);
  _tsconfigPath = tsconfigPath;
  _resolvers = {};
}

/** Maintainer test helper — clears resolver singleton between test cases. */
export function resetResolverForTest(): void {
  _projectRoot = null;
  _tsconfigPath = null;
  _resolvers = {};
}

function getResolver(
  kind: ImporterKind,
  importKind: ImportKind = "import",
): ResolverFactory {
  if (!_projectRoot) {
    throw new Error(
      "Codemap: configureResolver() must run before resolving imports",
    );
  }
  return (_resolvers[`${kind}:${importKind}`] ??= new ResolverFactory(
    resolverOptions(kind, importKind),
  ));
}

function resolverOptions(
  kind: ImporterKind,
  importKind: ImportKind = "import",
): NonNullable<ConstructorParameters<typeof ResolverFactory>[0]> {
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
  if (_tsconfigPath) {
    options.tsconfig = { configFile: _tsconfigPath };
  }
  return options;
}

/**
 * Resolve static imports, mutating each row's `resolved_path`, and collect `dependencies`
 * edges only when the target path is in `indexedPaths` (project files).
 */
export function resolveImports(
  absoluteFilePath: string,
  imports: ResolvableImport[],
  indexedPaths: Set<string>,
): DependencyRow[] {
  const root = _projectRoot!;
  const kind = importerKind(absoluteFilePath);
  const deps: DependencyRow[] = [];

  for (const imp of imports) {
    const resolver = getResolver(kind, imp.kind ?? "import");
    try {
      const result = resolver.resolveFileSync(absoluteFilePath, imp.source);
      if (result.path) {
        const relResolved = projectRelativePathFromResolved(root, result.path);
        if (relResolved === null) continue;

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
export function resolveModuleSpecifier(
  absoluteFilePath: string,
  source: string,
): string | null {
  return resolveSpecifier(
    getResolver(importerKind(absoluteFilePath)),
    absoluteFilePath,
    source,
  );
}

function resolveSpecifier(
  resolver: ResolverFactory,
  absoluteFilePath: string,
  source: string,
): string | null {
  const root = _projectRoot!;
  try {
    const result = resolver.resolveFileSync(absoluteFilePath, source);
    if (!result.path) return null;
    return projectRelativePathFromResolved(root, result.path);
  } catch {
    return null;
  }
}

/** Refresh filesystem lookups before resolving imports after a file-set change. */
export function refreshModuleResolution(): void {
  for (const resolver of Object.values(_resolvers)) resolver?.clearCache();
}

/** Resolve local imports without searching node_modules. */
export function createLocalModuleResolver() {
  const local: Partial<Record<ImporterKind, ResolverFactory>> = {};
  return (absoluteFilePath: string, source: string) => {
    const kind = importerKind(absoluteFilePath);
    const resolver = (local[kind] ??= new ResolverFactory({
      ...resolverOptions(kind),
      modules: [],
    }));
    return resolveSpecifier(resolver, absoluteFilePath, source);
  };
}
