import type { CodemapDatabase } from "../db";
import {
  loadBindingIndexContext,
  resolveExportedSymbol,
  resolveNameAtSite,
} from "./bindings-engine";
import type { BindingIndexContext } from "./bindings-engine";
import { createClassMembers, isPrivateName } from "./class-members";
import type { Member, Owner } from "./class-members";

interface MemberCall {
  file_path: string;
  callee_name: string;
  column_start: number;
  column_end: number;
  this_class_scope_id: number | null;
  this_is_static: number;
}

export interface MemberCalls {
  /** The class or interface member that the call leads to, when it is certain. */
  resolve(call: MemberCall, scopeOf: () => number): Member | undefined;
  /** For each file: the others that decide where its calls lead. */
  usedFiles(): ReadonlyMap<string, ReadonlySet<string>>;
}

interface Receiver {
  owner: Owner;
  isStatic: boolean;
}

const VALUE_KINDS = new Set([
  "const",
  "let",
  "var",
  "param",
  "function",
  "class",
]);

const CREATED = /^new ([\w$]+)\(\)$/;

/**
 * Follows the declared types of a receiver: `this.users.find()` over the field
 * `users`, its type, and that type's member `find`. Every class or interface on
 * the way has to be written in the code, so nothing is guessed.
 */
export function createMemberCalls(
  db: CodemapDatabase,
  ctx: BindingIndexContext,
  scopedFiles: ReadonlySet<string> | undefined,
): MemberCalls {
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

  const classMembers = createClassMembers(db, (file, importedName) => {
    reading.add(file);
    if (importedName === undefined) return;
    const target = importedFrom(file, importedName);
    if (target !== undefined) reading.add(target);
  });

  const declaration = (
    file: string,
    name: string,
    scope: number,
    kind: "type" | "value",
  ) => {
    const target = importedFrom(file, name);
    if (target !== undefined) reading.add(target);
    const context = contextOf(file);
    const { resolved_symbol_id } = resolveNameAtSite(context, {
      file_path: file,
      name,
      scope_local_id: scope,
      kind,
    });
    return resolved_symbol_id === null
      ? undefined
      : context.symbolsById(resolved_symbol_id);
  };

  /** `lib.Store` behind `import * as lib`. */
  const namespaceExport = (file: string, written: string, scope: number) => {
    const [root = "", name = ""] = written.split(".");
    const context = contextOf(file);
    const spec = context.importsByFile.get(file)?.get(root);
    const target = importedFrom(file, root);
    if (spec?.imported_name !== "*" || target === undefined) return undefined;
    reading.add(target);
    const { resolution_kind } = resolveNameAtSite(context, {
      file_path: file,
      name: root,
      scope_local_id: scope,
      kind: "value",
    });
    if (resolution_kind !== "imported") return undefined;
    const exported = resolveExportedSymbol(context, target, name)?.symbol;
    return exported && context.symbolsById(exported.id);
  };

  /** Blocks have no scope of their own, so a second `const s` hides which one is meant. */
  const isOnlyDeclaration = (symbol: {
    file_path: string;
    name: string;
    scope_local_id: number;
  }): boolean =>
    (contextOf(symbol.file_path)
      .symbolsInFile(symbol.file_path)
      ?.get(symbol.name)
      ?.filter(
        (other) =>
          other.scope_local_id === symbol.scope_local_id &&
          VALUE_KINDS.has(other.kind),
      ).length ?? 0) === 1;

  const typeOwner = (
    file: string,
    typeName: string,
    scope: number,
  ): Owner | undefined => {
    const symbol = typeName.includes(".")
      ? namespaceExport(file, typeName, scope)
      : declaration(file, typeName, scope, "type");
    if (symbol === undefined) return undefined;
    return symbol.kind === "class" || symbol.kind === "interface"
      ? classMembers.ownerOf(symbol.file_path, symbol.id)
      : symbol.kind === "const" || symbol.kind === "function"
        ? classMembers.ownerNamed(
            symbol.file_path,
            symbol.name,
            symbol.scope_local_id,
          )
        : undefined;
  };

  const classNamed = (
    file: string,
    name: string,
    scope: number,
  ): Owner | undefined => {
    const symbol = declaration(file, name, scope, "value");
    return symbol?.kind === "class" && isOnlyDeclaration(symbol)
      ? classMembers.ownerOf(symbol.file_path, symbol.id)
      : undefined;
  };

  const instance = (owner: Owner | undefined): Receiver | undefined =>
    owner && { owner, isStatic: false };

  const namedReceiver = (
    file: string,
    name: string,
    scope: number,
  ): Receiver | undefined => {
    const created = CREATED.exec(name)?.[1];
    if (created !== undefined)
      return instance(classNamed(file, created, scope));
    if (name.includes("(")) return undefined;
    const symbol = declaration(file, name, scope, "value");
    if (symbol === undefined || !isOnlyDeclaration(symbol)) return undefined;
    if (symbol.kind === "class") {
      const owner = classMembers.ownerOf(symbol.file_path, symbol.id);
      return owner && { owner, isStatic: true };
    }
    const typed = classMembers.typedSymbol(symbol.file_path, symbol.id);
    return typed?.type_name == null
      ? undefined
      : instance(
          typeOwner(typed.file_path, typed.type_name, typed.scope_local_id),
        );
  };

  const follow = (
    call: MemberCall,
    scopeOf: () => number,
  ): Member | undefined => {
    const [root, ...names] = call.callee_name.split(".");
    if (root === undefined || names.length === 0) return undefined;
    const nameOf = (index: number, isStatic: boolean) => ({
      name: names[index]!,
      isStatic,
      isPrivate:
        index === names.length - 1 &&
        isPrivateName(names[index]!, call.column_start, call.column_end),
    });

    let receiver: Receiver | undefined;
    let next = 0;
    if (root === "this" || root === "super") {
      if (call.this_class_scope_id === null) return undefined;
      receiver = {
        owner: {
          file_path: call.file_path,
          class_scope_id: call.this_class_scope_id,
        },
        isStatic: call.this_is_static === 1,
      };
    } else {
      receiver = namedReceiver(call.file_path, root, scopeOf());
    }

    while (receiver !== undefined) {
      const isLast: boolean = next === names.length - 1;
      const { owner, isStatic }: Receiver = receiver;
      const lookup =
        root === "super" && next === 0
          ? classMembers.findAbove
          : classMembers.find;
      const wanted = nameOf(next, isStatic);
      const member: Member | undefined = lookup(owner, wanted);
      if (isLast) return member;
      // Only the last name keeps its `#` in the index.
      const hidden: Member | undefined = lookup(owner, {
        ...wanted,
        isPrivate: true,
      });
      const link = member ?? hidden;
      if (link === undefined || link.type_name === null) return undefined;
      if (member && hidden && member.type_name !== hidden.type_name) {
        return undefined;
      }
      receiver = instance(
        typeOwner(link.file_path, link.type_name, link.scope_local_id),
      );
      next += 1;
    }
    return undefined;
  };

  return {
    resolve(call, scopeOf) {
      reading = used.get(call.file_path) ?? new Set();
      const member = follow(call, scopeOf);
      if (reading.size > 0) used.set(call.file_path, reading);
      return member;
    },
    usedFiles: () => used,
  };
}
