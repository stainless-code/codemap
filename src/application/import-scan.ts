import { readFileSync } from "node:fs";
import { extname, join } from "node:path";

import { getAdapterForExtension } from "../adapters/builtin";
import { MOCKS, TEST_LOADERS } from "../extractors/test-loaders";
import { parseScript } from "../parse-script";
import { extractFileData } from "../parser";
import { getRuntimeModuleResolver } from "../resolver";
import { hasScriptParts } from "../script-parts";
import { groupByPackage } from "./package-fallback";
import type { ImportGraph } from "./package-fallback";
import { ResolutionCache } from "./query-planner";
import type { ScannedImport, SpecifierIndex } from "./query-planner";

const SCRIPT = /\.[cm]?[jt]sx?$/i;
const FACTORY_WITHOUT_LOADER = String.raw`\(\s*["'][^"'\n]*["'],?\s*(?:\)|\{|(?:async\s*)?\(\)\s*=>)`;
const SEEN_ONLY_BY_FULL_EXTRACTION = new RegExp(
  String.raw`\b(?:require|${TEST_LOADERS.join("|")})\b` +
    String.raw`|\b(?:vi|vitest)\s*\.\s*(?:${MOCKS.join("|")})\b(?!${FACTORY_WITHOUT_LOADER})`,
);
const TEST_CALL = new RegExp(
  String.raw`(?<![\w$]|(?<!\.\.)\.)(?:describe|it|test|suite|context)\b` +
    String.raw`(?:\s|/\*(?:[^*]|\*(?!/))*\*/|//[^\r\n]*(?![^\r\n])|[)!?.]|\b(?:skip|only|todo|each)\b)*` +
    "[(<`]",
);

export function scannedGraph(
  root: string,
  specifiers: SpecifierIndex,
): ImportGraph {
  const resolver = getRuntimeModuleResolver();
  const cache = new ResolutionCache();
  const importsByFile = new Map<string, ScannedImport[]>();
  const targetsByFile = new Map<string, Set<string | null>>();
  let candidatesByTarget: Map<string, Set<string>> | undefined;
  let candidatesByPackage: ReturnType<typeof candidatesOfPackages> | undefined;

  const resolve = (file: string, { specifier, kind }: ScannedImport) =>
    cache.resolve(resolver, join(root, file), specifier, kind);

  function importsOf(file: string): ScannedImport[] {
    let imports = importsByFile.get(file);
    if (imports === undefined) {
      imports = parseImports(file, readSource(root, file));
      importsByFile.set(file, imports);
    }
    return imports;
  }

  function targetsOf(file: string): Set<string | null> {
    let targets = targetsByFile.get(file);
    if (targets === undefined) {
      targets = new Set(importsOf(file).map((entry) => resolve(file, entry)));
      targetsByFile.set(file, targets);
    }
    return targets;
  }

  function candidatesOfTargets(): Map<string, Set<string>> {
    const candidates = new Map<string, Set<string>>();
    for (const [file, entries] of specifiers) {
      if (!canImport(file)) continue;
      for (const entry of entries) {
        const target = resolve(file, entry);
        if (target === null || target === file) continue;
        const files = candidates.get(target);
        if (files) files.add(file);
        else candidates.set(target, new Set([file]));
      }
    }
    return candidates;
  }

  return {
    importersOf(targets) {
      candidatesByTarget ??= candidatesOfTargets();
      const candidates = candidatesByTarget;
      return targets.flatMap((target) =>
        [...(candidates.get(target) ?? [])]
          .filter((file) => targetsOf(file).has(target))
          .map((importer) => ({ importer, target })),
      );
    },
    importsOfPackage(name) {
      candidatesByPackage ??= candidatesOfPackages(specifiers);
      const files = new Set(
        candidatesByPackage.get(name)?.map(({ file }) => file),
      );
      return [...files].flatMap((file) =>
        (groupByPackage(importsOf(file)).get(name) ?? []).map((entry) => ({
          file,
          specifier: entry.specifier,
          resolvedPath: resolve(file, entry),
        })),
      );
    },
    isProjectFile: (path) => specifiers.has(path),
    hasTestSuite(file) {
      if (!SCRIPT.test(file)) return false;
      const source = readSource(root, file);
      return (
        TEST_CALL.test(source) &&
        extractFileData(join(root, file), source, file).testSuites.length > 0
      );
    },
  };
}

function canImport(file: string): boolean {
  return (
    SCRIPT.test(file) ||
    hasScriptParts(file) ||
    extname(file).toLowerCase() === ".css"
  );
}

function candidatesOfPackages(specifiers: SpecifierIndex) {
  return groupByPackage(
    [...specifiers]
      .filter(([file]) => canImport(file))
      .flatMap(([file, entries]) =>
        entries.map(({ specifier }) => ({ file, specifier })),
      ),
  );
}

function readSource(root: string, file: string): string {
  try {
    return readFileSync(join(root, file), "utf8");
  } catch {
    return "";
  }
}

const asImport = (specifier: string): ScannedImport => ({
  specifier,
  kind: "import",
});

function parseImportsFully(file: string, source: string): ScannedImport[] {
  const {
    imports = [],
    exports = [],
    dynamicImports = [],
  } = getAdapterForExtension(extname(file))?.parse({
    absPath: file,
    relPath: file,
    source,
  }) ?? {};
  return [
    ...imports.map(({ source: specifier, kind = "import" }) => ({
      specifier,
      kind,
    })),
    ...exports.flatMap(({ re_export_source: specifier }) =>
      specifier ? [asImport(specifier)] : [],
    ),
    ...dynamicImports.flatMap(({ source_kind, source_text }) =>
      source_kind === "literal" && source_text ? [asImport(source_text)] : [],
    ),
  ];
}

function parseImports(file: string, source: string): ScannedImport[] {
  if (hasScriptParts(file)) return parseImportsFully(file, source);
  if (!SCRIPT.test(file)) {
    const code = source.replace(/\/\*[^]*?\*\//g, "");
    return [
      ...code.matchAll(/@import\s+(?:url\(\s*)?["']([^"'\n]+)["']/gi),
    ].map(([, specifier = ""]) => asImport(specifier));
  }
  const { module, errors } = parseScript(file, source);
  const mayBeJsxInJsFile = errors.length > 0;
  if (mayBeJsxInJsFile || SEEN_ONLY_BY_FULL_EXTRACTION.test(source)) {
    return parseImportsFully(file, source);
  }
  return [
    ...module.staticImports.map((entry) => entry.moduleRequest.value),
    ...module.staticExports.flatMap(({ entries }) =>
      entries.flatMap(({ moduleRequest }) => moduleRequest?.value ?? []),
    ),
    ...module.dynamicImports.flatMap(({ moduleRequest: { start, end } }) => {
      const [, , text] = /^(["'])(.*)\1$/.exec(source.slice(start, end)) ?? [];
      return text ?? [];
    }),
  ].map(asImport);
}
