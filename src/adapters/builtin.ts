import { extractCssData } from "../css-parser";
import { dynamicImportsExtractor } from "../extractors/dynamic-imports";
import { extractMarkers, extractSuppressions } from "../markers";
import { extractFileData } from "../parser";
import { readScriptCode, SCRIPT_PART_KINDS } from "../script-parts";
import type { ScriptPartKind } from "../script-parts";
import type { LanguageAdapter, ParsedFilePayload, ParseContext } from "./types";

const TS_JS_EXT = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]);

/** External: a page may end with `return Astro.redirect("/")`. https://docs.astro.build/en/guides/routing/#dynamic-redirects */
const ASTRO_RETURN = /^A 'return' statement can only be used/;

function parseTsJs(ctx: ParseContext): ParsedFilePayload {
  const data = extractFileData(ctx.absPath, ctx.source, ctx.relPath, {
    collectCloneTokens: ctx.collectCloneTokens === true,
    captureEditPositions: ctx.captureEditPositions === true,
  });
  return {
    category: "ts",
    parseErrors: data.parseErrors,
    symbols: data.symbols,
    imports: data.imports,
    exports: data.exports,
    components: data.components,
    markers: data.markers,
    suppressions: extractSuppressions(ctx.source, ctx.relPath),
    typeMembers: data.typeMembers,
    typeHeritage: data.typeHeritage,
    calls: data.calls,
    importSpecifiers: data.importSpecifiers,
    scopes: data.scopes,
    references: data.references,
    fileMetrics: data.fileMetrics,
    functionParams: data.functionParams,
    runtimeMarkers: data.runtimeMarkers,
    testSuites: data.testSuites,
    dynamicImports: data.dynamicImports,
    jsxElements: data.jsxElements,
    jsxAttributes: data.jsxAttributes,
    asyncCalls: data.asyncCalls,
    tryCatchRows: data.tryCatchRows,
    decorators: data.decorators,
    hasSideEffects: data.hasSideEffects,
    ...(data.cloneTokens !== undefined
      ? { cloneTokens: data.cloneTokens }
      : {}),
  };
}

function parseCss(ctx: ParseContext): ParsedFilePayload {
  const cssData = extractCssData(ctx.absPath, ctx.source, ctx.relPath);
  return {
    category: "css",
    cssVariables: cssData.variables,
    cssClasses: cssData.classes,
    cssKeyframes: cssData.keyframes,
    markers: cssData.markers,
    suppressions: extractSuppressions(ctx.source, ctx.relPath),
    cssImportSources: cssData.importSources.map((row) => row.source),
    cssImports: cssData.importSources,
  };
}

function parseScriptParts(
  kind: ScriptPartKind,
  ctx: ParseContext,
): ParsedFilePayload {
  const { code, lang } = readScriptCode(kind, ctx.source);
  const data = extractFileData(ctx.absPath, code, ctx.relPath, {
    captureEditPositions: ctx.captureEditPositions === true,
    lang,
    extractors: [dynamicImportsExtractor],
  });
  return {
    ...parseText(ctx),
    category: "ts",
    parseErrors: data.parseErrors.filter(
      ({ message }) => kind !== "astro" || !ASTRO_RETURN.test(message),
    ),
    imports: data.imports,
    importSpecifiers: data.importSpecifiers,
    exports: data.exports.filter((row) => row.is_re_export === 1),
    dynamicImports: data.dynamicImports.filter(
      (row) => row.source_kind === "literal",
    ),
  };
}

function parseText(ctx: ParseContext): ParsedFilePayload {
  return {
    category: "text",
    markers: extractMarkers(ctx.source, ctx.relPath),
    suppressions: extractSuppressions(ctx.source, ctx.relPath),
  };
}

const TEXT_ADAPTER = "builtin.text";

/**
 * Built-in adapters (oxc TS/JS, Lightning CSS, script parts, text/markers). Order matters for the first match.
 */
export const BUILTIN_ADAPTERS: readonly LanguageAdapter[] = [
  {
    id: "builtin.ts-js",
    extensions: [...TS_JS_EXT],
    parse: parseTsJs,
  },
  {
    id: "builtin.css",
    extensions: [".css"],
    parse: parseCss,
  },
  ...SCRIPT_PART_KINDS.map((kind) => ({
    id: `builtin.${kind}`,
    extensions: [`.${kind}`],
    parse: (ctx: ParseContext) => parseScriptParts(kind, ctx),
  })),
  {
    id: TEXT_ADAPTER,
    extensions: [".md", ".mdc", ".yml", ".yaml", ".txt", ".json", ".sh"],
    parse: parseText,
  },
];

export const IMPORTING_EXTENSIONS: readonly string[] = BUILTIN_ADAPTERS.filter(
  ({ id }) => id !== TEXT_ADAPTER,
).flatMap(({ extensions }) => extensions);

// WeakMap-keyed so future plugin-registered adapter arrays also memoise without
// leaking refs.
const adapterIndexCache = new WeakMap<
  readonly LanguageAdapter[],
  Map<string, LanguageAdapter>
>();

function buildAdapterIndex(
  adapters: readonly LanguageAdapter[],
): Map<string, LanguageAdapter> {
  const index = new Map<string, LanguageAdapter>();
  for (const a of adapters) {
    for (const ext of a.extensions) {
      const key = ext.toLowerCase();
      if (!index.has(key)) index.set(key, a);
    }
  }
  return index;
}

/**
 * First-match adapter lookup by file extension. `ext` must include the
 * leading dot (`.tsx`); returns `undefined` when nothing matches (the
 * indexer then falls back to markers-only text).
 */
export function getAdapterForExtension(
  ext: string,
  adapters: readonly LanguageAdapter[] = BUILTIN_ADAPTERS,
): LanguageAdapter | undefined {
  let index = adapterIndexCache.get(adapters);
  if (index === undefined) {
    index = buildAdapterIndex(adapters);
    adapterIndexCache.set(adapters, index);
  }
  return index.get(ext.toLowerCase());
}
