import { extname } from "node:path";

export type ImporterKind = "typescript" | "javascript" | "css";

export const EXTENSION_ALIAS: Record<ImporterKind, Record<string, string[]>> = {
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
