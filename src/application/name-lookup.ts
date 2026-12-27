import type { CodemapDatabase } from "../db";
import {
  loadBindingIndexContext,
  resolveExportedSymbol,
  resolveNameAtSite,
} from "./bindings-engine";
import type { BindingIndexContext } from "./bindings-engine";

export type Declaration = NonNullable<
  ReturnType<BindingIndexContext["symbolsById"]>
>;

export interface Place {
  file_path: string;
  scope: number;
}

export type NameLookup = ReturnType<typeof createNameLookup>;

const VALUE_KINDS = new Set([
  "const",
  "let",
  "var",
  "param",
  "function",
  "class",
]);

export function createNameLookup(
  db: CodemapDatabase,
  ctx: BindingIndexContext,
  scopedFiles: ReadonlySet<string> | undefined,
) {
  const used = new Map<string, Set<string>>();
  let reading = new Set<string>();

  const lazyContexts = new Map<string, BindingIndexContext>();
  const contextOf = (file: string): BindingIndexContext => {
    if (scopedFiles === undefined || scopedFiles.has(file)) return ctx;
    let context = lazyContexts.get(file);
    if (context === undefined) {
      context = loadBindingIndexContext(db, [file]);
      lazyContexts.set(file, context);
    }
    return context;
  };

  const importedFrom = (file: string, name: string) => {
    const context = contextOf(file);
    const spec = context.importsByFile.get(file)?.get(name);
    if (spec === undefined) return undefined;
    return spec.resolved_path === undefined
      ? context.depsByFile.get(file)?.get(spec.source)
      : (spec.resolved_path ?? undefined);
  };

  const noteRead = (file: string, importedName?: string): void => {
    reading.add(file);
    if (importedName === undefined) return;
    const target = importedFrom(file, importedName);
    if (target !== undefined) reading.add(target);
  };

  const declaration = (
    { file_path, scope }: Place,
    name: string,
    kind: "type" | "value",
  ): Declaration | undefined => {
    noteRead(file_path, name);
    const context = contextOf(file_path);
    const { resolved_symbol_id } = resolveNameAtSite(context, {
      file_path,
      name,
      scope_local_id: scope,
      kind,
    });
    return resolved_symbol_id === null
      ? undefined
      : context.symbolsById(resolved_symbol_id);
  };

  const importedModule = (
    { file_path, scope }: Place,
    name: string,
  ): string | undefined => {
    const context = contextOf(file_path);
    const target = importedFrom(file_path, name);
    if (
      target === undefined ||
      context.importsByFile.get(file_path)?.get(name)?.imported_name !== "*"
    ) {
      return undefined;
    }
    const { resolution_kind } = resolveNameAtSite(context, {
      file_path,
      name,
      scope_local_id: scope,
      kind: "value",
    });
    return resolution_kind === "imported" ? target : undefined;
  };

  const loadedModules = new Map<string, Map<string, string>>();
  const loadsOf = db.query<{ source_text: string; resolved_path: string }>(
    `SELECT source_text, resolved_path FROM dynamic_imports
     WHERE file_path = ? AND source_kind = 'literal' AND resolved_path IS NOT NULL`,
  );
  const loadedModule = (file: string, source: string): string | undefined => {
    let modules = loadedModules.get(file);
    if (modules === undefined) {
      modules = new Map(
        loadsOf
          .all(file)
          .map(({ source_text, resolved_path }) => [
            source_text,
            resolved_path,
          ]),
      );
      loadedModules.set(file, modules);
    }
    return modules.get(source);
  };

  const exportOf = (module: string, name: string): Declaration | undefined => {
    reading.add(module);
    const context = contextOf(module);
    const id = resolveExportedSymbol(context, module, name)?.symbol?.id;
    const symbol = id === undefined ? undefined : context.symbolsById(id);
    if (symbol) reading.add(symbol.file_path);
    return symbol;
  };

  /** Blocks have no scope of their own, so a second `const s` hides which one is meant. */
  const onlyDeclaration = ({
    file_path,
    name,
    scope_local_id,
  }: Declaration): Declaration | undefined => {
    const [only, ...others] =
      contextOf(file_path)
        .symbolsInFile(file_path)
        ?.get(name)
        ?.filter(
          (symbol) =>
            symbol.scope_local_id === scope_local_id &&
            VALUE_KINDS.has(symbol.kind),
        ) ?? [];
    return others.length === 0 ? only : undefined;
  };

  const readFor = <T>(filePath: string, read: () => T): T => {
    reading = used.get(filePath) ?? new Set();
    const result = read();
    if (reading.size > 0) used.set(filePath, reading);
    return result;
  };

  return {
    declaration,
    exportOf,
    importedModule,
    loadedModule,
    noteRead,
    onlyDeclaration,
    readFor,
    usedFiles: (): ReadonlyMap<string, ReadonlySet<string>> => used,
  };
}
