import { extname, join } from "node:path";

import type { ResolverFactory } from "oxc-resolver";

import { NEAREST_TSCONFIG } from "./constants";
import type { ImportKind, ImportRow, DependencyRow } from "./db";
import { DiskAnswers } from "./disk-answers";
import { createDiskSpelling } from "./disk-spelling";
import type { DiskSpelling } from "./disk-spelling";
import { createImportFolderFinder } from "./import-places";
import { oxcResolver } from "./lazy-packages";
import {
  createOwnPackages,
  isDeclarationFile,
  packageNameOfSpecifier,
} from "./own-packages";
import type { OwnPackage, OwnPackages } from "./own-packages";
import { createSourceFinder } from "./own-source";
import {
  applyPathRemaps,
  canonicalFsPath,
  projectRelativePathFromResolved,
} from "./path-containment";
import type { PathRemap } from "./path-containment";
import { createTsconfigReader, mappedTargets } from "./tsconfig";
import type { TsconfigReader } from "./tsconfig";

let _projectRoot: string | null = null;
type ImporterKind = "typescript" | "javascript" | "css";
let runtimeResolver: ModuleResolver | null = null;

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

/**
 * Those files run, so they stay the target, and a declaration only answers
 * where nothing else does. `node_modules` is left out: packages from npm stay
 * external.
 */
const DECLARATION_OPTIONS = {
  extensions: [".d.ts", ".d.mts", ".d.cts"],
  extensionAlias: {
    ".js": [".d.ts"],
    ".jsx": [".d.ts"],
    ".mjs": [".d.mts"],
    ".cjs": [".d.cts"],
  },
  mainFields: ["types", "typings"],
  modules: [],
};

export function isFirstChoice(
  kind: ImporterKind,
  place: string,
  found: string | null,
): boolean {
  const extension = extname(place);
  const [first] = EXTENSION_ALIAS[kind][extension] ?? [];
  return first === undefined
    ? found === place || found === `${place}.ts`
    : found === place.slice(0, -extension.length) + first;
}

const JS_IMPORTER_EXTENSIONS = new Set([".js", ".jsx", ".mjs", ".cjs"]);

export function isStylesheet(filePath: string): boolean {
  return extname(filePath).toLowerCase() === ".css";
}

export function isCssFileSpecifier(source: string): boolean {
  return /^(?:\.\.?\/|[^@/#~:][^:]*\.css(?:[?#]|$))/i.test(source);
}

export function isDependencyPath(path: string): boolean {
  return /(?:^|\/)node_modules\//.test(path);
}

export function isPackageSpecifier(source: string): boolean {
  return /^(?:@[^/]+\/)?[^./#@:][^/:]*(?:\/|$)/.test(source);
}

export function withoutQuery(specifier: string): string {
  // `./icon.svg?raw` and `./worker?worker` use the file before the `?`.
  return specifier.replace(/\?.*$/, "");
}

export function importerKind(absoluteFilePath: string): ImporterKind {
  if (isStylesheet(absoluteFilePath)) return "css";
  return JS_IMPORTER_EXTENSIONS.has(extname(absoluteFilePath).toLowerCase())
    ? "javascript"
    : "typescript";
}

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
  conditionsFor: unconfiguredResolver,
  createLocalModuleResolver: unconfiguredResolver,
  createImportFolders: unconfiguredResolver,
  refreshModuleResolution: () => {},
  syncResolverInputs: () => {},
  keepAnswers: () => () => {},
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
  conditions: readonly string[],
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
      conditionNames: ["node", importKind, ...conditions],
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
  if (tsconfigPath === NEAREST_TSCONFIG) options.tsconfig = NEAREST_TSCONFIG;
  else if (tsconfigPath) options.tsconfig = { configFile: tsconfigPath };
  return options;
}

interface Query {
  file: string;
  importKind: ImportKind;
  conditions: readonly string[];
  onlyDeclarations: boolean;
}

export type ModuleResolver = ReturnType<typeof createModuleResolver>;

export function createModuleResolver(
  projectRoot: string,
  tsconfigPath: string | null,
  options?: { remapPrefixes?: readonly PathRemap[] },
) {
  const root = canonicalFsPath(projectRoot);
  const remapPrefixes = options?.remapPrefixes;
  let diskSpelling: { spell?: DiskSpelling } | undefined;
  let tsconfigs: TsconfigReader | undefined;
  let ownPackages: OwnPackages | undefined;
  const tsconfigReader = (): TsconfigReader =>
    (tsconfigs ??= createTsconfigReader(tsconfigPath, remapPrefixes));
  const answers = new DiskAnswers();
  const { isBuilt, sourceOf, placesOf } = createSourceFinder(
    root,
    tsconfigReader,
    answers,
  );
  let installChanges = 0;

  const ownPackageReader = (): OwnPackages =>
    (ownPackages ??= createOwnPackages(root, answers, () => installChanges++));

  function ownPackageOf(file: string, source: string): OwnPackage | undefined {
    if (!isPackageSpecifier(source)) return undefined;
    const path = projectRelativePathFromResolved(root, file);
    if (path === null) return undefined;
    return ownPackageReader().packageOfImport(path, source);
  }

  function spell(path: string): string {
    if (isDependencyPath(path)) return path;
    diskSpelling ??= { spell: createDiskSpelling(root) };
    return diskSpelling.spell?.(path) ?? path;
  }
  let inputsFingerprint: string | null = null;

  function createLookup(modules?: string[]) {
    const factories = new Map<string, ResolverFactory>();
    let knownInstallChanges = installChanges;

    function find(
      { file, importKind, conditions, onlyDeclarations }: Query,
      source: string,
      tsconfig: string | null,
    ): { path?: string; error?: string } {
      const kind = importerKind(file);
      const key = [
        kind,
        importKind,
        tsconfig,
        onlyDeclarations,
        ...conditions,
      ].join("\0");
      let factory = factories.get(key);
      if (factory === undefined) {
        const options = resolverOptions(kind, importKind, tsconfig, conditions);
        if (modules !== undefined) options.modules = modules;
        if (onlyDeclarations) Object.assign(options, DECLARATION_OPTIONS);
        factory = new (oxcResolver().ResolverFactory)(options);
        factories.set(key, factory);
      }
      try {
        const { path, error } = factory.resolveFileSync(file, source);
        const remapped =
          path !== undefined && remapPrefixes !== undefined
            ? applyPathRemaps(path, remapPrefixes)
            : path;
        const relative =
          remapped && projectRelativePathFromResolved(root, remapped);
        return relative ? { path: spell(relative) } : { error };
      } catch (error) {
        return { error: String(error) };
      }
    }

    /**
     * External: oxc-resolver applies no `paths` to a file that no tsconfig
     * includes, such as a test or a script, and resolves nothing at all below
     * a tsconfig that extends or references a missing file.
     */
    function findWithoutProject(
      query: Query,
      source: string,
      error = "",
    ): string | null {
      for (const mapping of tsconfigReader().mappingsFor(query.file)) {
        const { paths, baseUrl } = mappedTargets(mapping, source);
        for (const target of [...paths, ...baseUrl]) {
          const { path } = find(query, target, null);
          if (path !== undefined) return path;
        }
      }
      return /tsconfig/i.test(error)
        ? (find(query, source, null).path ?? null)
        : null;
    }

    function findInProject(query: Query, source: string): string | null {
      const { path, error } = find(query, source, tsconfigPath);
      if (path !== undefined) return path;
      return isStylesheet(query.file) || tsconfigPath !== NEAREST_TSCONFIG
        ? null
        : findWithoutProject(query, source, error);
    }

    function findOwn(
      query: Query,
      source: string,
      ownPackage: OwnPackage,
      found: string | null,
    ): string | null {
      if (found !== null && !isBuilt(ownPackage, found)) return found;
      const { importKind, conditions } = query;
      const { directory, exports } = ownPackage;
      const subpath = `.${source.slice(packageNameOfSpecifier(source).length)}`;
      const folder = join(root, directory);
      const search = (options: Partial<Query>): string | null =>
        (exports
          ? find(
              {
                ...query,
                ...options,
                file: join(folder, `index${extname(query.file)}`),
              },
              source,
              null,
            )
          : find({ ...query, ...options }, join(folder, subpath), null)
        ).path ?? null;
      const linked =
        found ??
        (conditions.length > 0 ? search({}) : null) ??
        search({ conditions: [] });
      if (linked !== null && !isBuilt(ownPackage, linked)) return linked;
      for (const names of new Set([conditions, []])) {
        const path = sourceOf(ownPackage, subpath, [
          "node",
          importKind,
          ...names,
        ]);
        if (path !== undefined) return spell(path);
      }
      return (
        search({
          conditions: ["types", ...conditions],
          onlyDeclarations: true,
        }) ?? linked
      );
    }

    return (
      file: string,
      specifier: string,
      importKind: ImportKind = "import",
    ): string | null => {
      const source = withoutQuery(specifier);
      const query = {
        file,
        importKind,
        conditions: [],
        onlyDeclarations: false,
      };
      if (isStylesheet(file)) {
        return isCssFileSpecifier(source) ? findInProject(query, source) : null;
      }
      const ownPackage = ownPackageOf(file, source);
      if (knownInstallChanges !== installChanges) {
        knownInstallChanges = installChanges;
        // They remember where the links lead.
        factories.clear();
      }
      const conditions = /^\.\.?(?:\/|$)/.test(source)
        ? []
        : tsconfigReader().conditionsFor(file);
      const found =
        (conditions.length > 0
          ? findInProject({ ...query, conditions }, source)
          : null) ?? findInProject(query, source);
      return (
        (ownPackage === undefined
          ? found
          : findOwn({ ...query, conditions }, source, ownPackage, found)) ??
        findInProject({ ...query, conditions, onlyDeclarations: true }, source)
      );
    };
  }

  let lookup = createLookup();

  function resolveImports(
    absoluteFilePath: string,
    imports: ImportRow[],
    indexedPaths: Set<string>,
  ): DependencyRow[] {
    const deps: DependencyRow[] = [];

    for (const imp of imports) {
      const target = lookup(absoluteFilePath, imp.source, imp.kind);
      if (target === null) continue;
      imp.resolved_path = target;

      if (indexedPaths.has(target)) {
        deps.push({ from_path: imp.file_path, to_path: target });
      }
    }

    return deps;
  }

  function conditionsFor(absoluteFilePath: string): readonly string[] {
    return tsconfigReader().conditionsFor(absoluteFilePath);
  }

  function resolveModuleSpecifier(
    absoluteFilePath: string,
    source: string,
    importKind?: ImportKind,
  ): string | null {
    return lookup(absoluteFilePath, source, importKind);
  }

  /**
   * External: the `clearCache()` empties the resolver's lookup caches only, and
   * whether it reloads config contents is undocumented.
   */
  function refreshModuleResolution(): void {
    diskSpelling = undefined;
    tsconfigs = undefined;
    ownPackages = undefined;
    answers.refresh();
    lookup = createLookup();
  }

  /**
   * A long-running process (watch, MCP, HTTP) keeps its resolvers across runs:
   * another process may have changed the tsconfig or a `package.json` and
   * rebuilt the index, after which this process's own fingerprint check looks
   * current. Its factories would then resolve with the old config and persist
   * stale `resolved_path` values.
   */
  function syncResolverInputs(fingerprint: string): void {
    if (inputsFingerprint === fingerprint) return;
    inputsFingerprint = fingerprint;
    refreshModuleResolution();
  }

  function keepAnswers(): () => void {
    answers.keep();
    return () => answers.forget();
  }

  /**
   * The project's own packages can be linked there, so what `isOwnImport`
   * names uses it, and a declaration file that is found is checked there too,
   * because a package goes first.
   */
  function createLocalModuleResolver(isOwnImport: (source: string) => boolean) {
    const lookupLocally = createLookup([]);
    return (
      file: string,
      source: string,
      importKind?: ImportKind,
    ): string | null => {
      if (isOwnImport(source)) {
        return lookup(file, source, importKind);
      }
      const path = lookupLocally(file, source, importKind);
      return path !== null && isDeclarationFile(path)
        ? lookup(file, source, importKind)
        : path;
    };
  }

  const createImportFolders = () =>
    createImportFolderFinder(root, tsconfigReader(), ownPackageReader(), {
      placesOf,
    });

  return {
    resolveImports,
    resolveModuleSpecifier,
    createImportFolders,
    conditionsFor,
    refreshModuleResolution,
    syncResolverInputs,
    keepAnswers,
    createLocalModuleResolver,
  };
}
