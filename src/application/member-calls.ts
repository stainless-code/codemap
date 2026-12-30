import type { CodemapDatabase } from "../db";
import {
  isProperty,
  isReplaceable,
  isValuePath,
  ownProperty,
  parseValueType,
} from "../value-type";
import type { ValuePath, ValueRoot, ValueStep, ValueType } from "../value-type";
import type { BindingIndexContext } from "./bindings-engine";
import { KNOWN_KEY_SQL } from "./calls-through-keys";
import { createClassMembers, isPrivateName } from "./class-members";
import type { Member, Owner, TypedSymbol } from "./class-members";
import { createNameLookup } from "./name-lookup";
import type { Declaration, Place } from "./name-lookup";

interface MemberCall {
  id: number;
  file_path: string;
  callee_name: string;
  column_start: number;
  column_end: number;
  this_class_scope_id: number | null;
  this_is_static: number;
  receiver_type: string | null;
}

interface PlaceInObject {
  object_symbol_id: number;
  path: readonly string[];
}

export interface MemberTarget {
  id: number;
  file_path: string;
  receiverId?: number | undefined;
  inObject?: (PlaceInObject & { is_replaceable: boolean }) | undefined;
}

export interface MemberCalls {
  resolve(call: MemberCall, scope: number): MemberTarget | undefined;
  resolveKey(
    call: MemberCall,
    scope: number,
  ): { target?: MemberTarget | undefined; objectId?: number | undefined };
  loadedExport(variable: Declaration): MemberTarget | undefined;
  usedFiles(): ReadonlyMap<string, ReadonlySet<string>>;
}

type Value = { without?: readonly string[] } & (
  | {
      kind: "instance" | "class";
      owner: Owner & { id?: number };
      onlyInherited?: boolean;
    }
  | { kind: "function"; symbol: TypedSymbol; self?: Value | undefined }
  | { kind: "object"; properties: Record<string, ValueType>; site: Site }
  | { kind: "module"; file_path: string }
  | { kind: "promise"; settled: Value }
);

interface Site extends Place {
  self?: Value | undefined;
  argument?: (() => Value | undefined) | undefined;
  inObject?: PlaceInObject | undefined;
}

const siteOfProperty = (site: Site, name: string): Site => ({
  ...site,
  inObject: site.inObject && {
    ...site.inObject,
    path: [...site.inObject.path, name],
  },
});

const moduleAt = (file_path: string | undefined): Value | undefined =>
  file_path === undefined ? undefined : { kind: "module", file_path };

const VARIABLE_KINDS = new Set(["const", "let", "var", "param"]);

export function createMemberCalls(
  db: CodemapDatabase,
  ctx: BindingIndexContext,
  scopedFiles: ReadonlySet<string> | undefined,
): MemberCalls {
  const names = createNameLookup(db, ctx, scopedFiles);
  const classMembers = createClassMembers(db, names.noteRead);

  const types = new Map<number, ValueType | undefined>();
  const writtenType = ({
    id,
    value_type,
  }: TypedSymbol): ValueType | undefined => {
    if (!types.has(id)) types.set(id, parseValueType(value_type));
    return types.get(id);
  };

  const beingFollowed = new Set<number>();
  const typeOf = (
    symbol: TypedSymbol,
    from: Pick<Site, "self" | "argument" | "inObject"> = {},
  ): Value | undefined => {
    const type = writtenType(symbol);
    if (type === undefined || beingFollowed.has(symbol.id)) return undefined;
    beingFollowed.add(symbol.id);
    const value = evaluate(type, {
      ...from,
      file_path: symbol.file_path,
      scope: symbol.scope_local_id,
    });
    beingFollowed.delete(symbol.id);
    return value;
  };

  const valueOf = (found: Declaration | undefined): Value | undefined => {
    const symbol = found && names.onlyDeclaration(found);
    if (symbol === undefined) return undefined;
    const { id, file_path, name, kind, scope_local_id } = symbol;
    if (kind === "class") {
      const owner = classMembers.ownerOf(file_path, id);
      return owner && { kind: "class", owner };
    }
    const typed = classMembers.typedSymbol(file_path, id);
    if (kind === "function") {
      return {
        kind: "function",
        symbol: typed ?? { id, file_path, scope_local_id, value_type: null },
      };
    }
    if (!VARIABLE_KINDS.has(kind)) return undefined;
    if (typed) {
      return typeOf(typed, { inObject: { object_symbol_id: id, path: [] } });
    }
    const owner = classMembers.ownerNamed(file_path, name, scope_local_id);
    return owner && { kind: "class", owner };
  };

  const instanceOf = (site: Site, typeName: string): Value | undefined => {
    const symbol = names.declaration(site, typeName, "type");
    if (symbol === undefined) return undefined;
    const { id, file_path, name, kind, scope_local_id } = symbol;
    if (kind === "type") {
      const alias = classMembers.typedSymbol(file_path, id);
      return alias && typeOf(alias);
    }
    const owner =
      kind === "class" || kind === "interface"
        ? classMembers.ownerOf(file_path, id)
        : classMembers.ownerNamed(file_path, name, scope_local_id);
    return owner && { kind: "instance", owner };
  };

  const areConstructors = (site: Site, typeNames: readonly string[]): boolean =>
    typeNames.every((typeName) => {
      const symbol = names.declaration(site, typeName, "type");
      const typed =
        symbol && classMembers.typedSymbol(symbol.file_path, symbol.id);
      const type = typed && writtenType(typed);
      if (!type || !isValuePath(type) || beingFollowed.has(typed.id))
        return false;
      const [root] = type;
      if (typeof root === "string" || !("constructs" in root)) return false;
      beingFollowed.add(typed.id);
      const { file_path, scope_local_id } = typed;
      const isConstructor = areConstructors(
        { file_path, scope: scope_local_id },
        root.constructs,
      );
      beingFollowed.delete(typed.id);
      return isConstructor;
    });

  const rootOf = (root: ValueRoot, site: Site): Value | undefined => {
    if (root === "this") return site.self;
    if (typeof root === "string") {
      return (
        moduleAt(names.importedModule(site, root)) ??
        valueOf(names.declaration(site, root, "value"))
      );
    }
    if ("type" in root) {
      const value = evaluate(root.type, site);
      if (value === undefined || root.without === undefined) return value;
      return {
        ...value,
        without: [...root.without, ...(value.without ?? [])],
      };
    }
    if ("import" in root) {
      return moduleAt(names.loadedModule(site.file_path, root.import));
    }
    if ("this" in root) {
      return {
        kind: root.isStatic ? "class" : "instance",
        owner: { file_path: site.file_path, class_scope_id: root.this },
      };
    }
    return "argument" in root && areConstructors(site, root.argument)
      ? site.argument?.()
      : undefined;
  };

  const memberOf = (
    value: Extract<Value, { owner: Owner }>,
    name: string,
    isPrivate: boolean,
  ): Member | undefined => {
    const lookup = value.onlyInherited
      ? classMembers.findAbove
      : classMembers.find;
    const isStatic = value.kind === "class";
    return lookup(value.owner, { name, isPrivate, isStatic });
  };

  const propertyOf = (value: Value, name: string): Value | undefined => {
    if (value.without?.includes(name)) return undefined;
    switch (value.kind) {
      case "instance":
      case "class": {
        const isPrivate = name.startsWith("#");
        const member = memberOf(
          value,
          isPrivate ? name.slice(1) : name,
          isPrivate,
        );
        if (member === undefined) return undefined;
        const self: Value = { kind: value.kind, owner: value.owner };
        return member.kind === "method"
          ? { kind: "function", symbol: member, self }
          : typeOf(member, { self });
      }
      case "module": {
        return valueOf(names.exportOf(value.file_path, name));
      }
      case "object": {
        const type = ownProperty(value.properties, name);
        return type === undefined
          ? undefined
          : evaluate(type, siteOfProperty(value.site, name));
      }
      default: {
        return undefined;
      }
    }
  };

  const hasOwnThen = (value: Value): boolean => {
    if (value.without?.includes("then")) return true;
    if (value.kind === "object") {
      return ownProperty(value.properties, "then") !== undefined;
    }
    return (
      (value.kind === "instance" || value.kind === "class") &&
      memberOf(value, "then", false) !== undefined
    );
  };

  const follow = (
    value: Value,
    step: ValueStep,
    site: Site,
  ): Value | undefined => {
    if (step === "await") {
      if (value.kind === "promise") return value.settled;
      return hasOwnThen(value) ? undefined : value;
    }
    if (step === "promise") {
      return value.kind === "promise"
        ? value
        : { kind: "promise", settled: value };
    }
    if (step === "new") {
      return value.kind === "class"
        ? { ...value, kind: "instance" }
        : undefined;
    }
    if (isProperty(step)) return propertyOf(value, step.slice(1));
    const [argument] = step;
    return value.kind === "function"
      ? typeOf(value.symbol, {
          self: value.self,
          argument: () =>
            argument === undefined ? undefined : evaluate(argument, site),
        })
      : undefined;
  };

  const evaluate = (type: ValueType, site: Site): Value | undefined => {
    if (typeof type === "string") return instanceOf(site, type);
    if (!isValuePath(type)) return { kind: "object", properties: type, site };
    const [root, ...steps] = type;
    let value = rootOf(root, site);
    for (const step of steps) {
      if (value === undefined) return undefined;
      value = follow(value, step, site);
    }
    return value;
  };

  const receiverOf = (call: MemberCall, scope: number): Value | undefined => {
    const site: Site = { file_path: call.file_path, scope };
    const written = parseValueType(call.receiver_type);
    if (written !== undefined) return evaluate(written, site);
    const [root = "", ...properties] = call.callee_name.split(".").slice(0, -1);
    const self: Value | undefined =
      call.this_class_scope_id === null
        ? undefined
        : {
            kind: call.this_is_static === 1 ? "class" : "instance",
            owner: {
              file_path: call.file_path,
              class_scope_id: call.this_class_scope_id,
            },
            ...(root === "super" && { onlyInherited: true }),
          };
    const path: ValuePath = [
      root === "super" ? "this" : root,
      ...properties.map((name): ValueStep => `.${name}`),
    ];
    return evaluate(path, { ...site, self });
  };

  const functionIn = (
    receiver: Value,
    name: string,
    isPrivate: boolean,
  ): MemberTarget | undefined => {
    if (receiver.without?.includes(name)) return undefined;
    if (receiver.kind === "instance" || receiver.kind === "class") {
      return memberOf(receiver, name, isPrivate);
    }
    if (receiver.kind === "module")
      return names.exportOf(receiver.file_path, name);
    if (receiver.kind !== "object") return undefined;
    const value = propertyOf(receiver, name);
    const place = siteOfProperty(receiver.site, name).inObject;
    const inObject = place && {
      ...place,
      is_replaceable: isReplaceable(ownProperty(receiver.properties, name)),
    };
    if (value?.kind === "function") {
      const { id, file_path } = value.symbol;
      return { id, file_path, inObject };
    }
    return value?.kind === "class" && value.owner.id !== undefined
      ? { id: value.owner.id, file_path: value.owner.file_path, inObject }
      : undefined;
  };

  const idOfClass = (value: Value): number | undefined =>
    "owner" in value ? classMembers.symbolIdOf(value.owner) : undefined;

  const knownKey = db.query<{ key: string | number | null }>(
    `SELECT ${KNOWN_KEY_SQL} AS key FROM calls c WHERE c.id = ?`,
  );
  const keyOf = (call: MemberCall): string | undefined => {
    const { id, file_path, callee_name } = call;
    const [root] = callee_name
      .slice(callee_name.indexOf("[") + 1, -1)
      .split(".");
    names.noteRead(file_path, root);
    return knownKey.get(id)?.key?.toString();
  };

  const objectVariable = (
    call: MemberCall,
    scope: number,
  ): Declaration | undefined => {
    const type = parseValueType(call.receiver_type);
    if (type === undefined || !isValuePath(type)) return undefined;
    const [name, ...steps] = type;
    return typeof name === "string" && steps.length === 0
      ? names.declaration({ file_path: call.file_path, scope }, name, "value")
      : undefined;
  };

  return {
    resolveKey: (call, scope) =>
      names.readFor(call.file_path, () => {
        const receiver =
          call.receiver_type === null ? undefined : receiverOf(call, scope);
        const key = keyOf(call);
        const target =
          receiver && key !== undefined
            ? functionIn(receiver, key, false)
            : undefined;
        const classId = receiver && idOfClass(receiver);
        return {
          target: target && { ...target, receiverId: classId },
          objectId: classId ?? objectVariable(call, scope)?.id,
        };
      }),
    resolve: (call, scope) =>
      names.readFor(call.file_path, () => {
        const receiver = receiverOf(call, scope);
        const name = call.callee_name.slice(
          call.callee_name.lastIndexOf(".") + 1,
        );
        const target =
          receiver &&
          functionIn(
            receiver,
            name,
            isPrivateName(name, call.column_start, call.column_end),
          );
        return (
          target && {
            ...target,
            receiverId: idOfClass(receiver),
          }
        );
      }),
    loadedExport: (variable) =>
      names.readFor(variable.file_path, () => {
        const { id, file_path, kind } = variable;
        if (!VARIABLE_KINDS.has(kind) || !names.onlyDeclaration(variable)) {
          return undefined;
        }
        const typed = classMembers.typedSymbol(file_path, id);
        const type = typed && writtenType(typed);
        if (!type || !isValuePath(type) || type.length !== 2) return undefined;
        const [root, step] = type;
        if (typeof root === "string" || !("import" in root)) return undefined;
        const module = names.loadedModule(file_path, root.import);
        return module !== undefined && isProperty(step!)
          ? names.exportOf(module, step.slice(1))
          : undefined;
      }),
    usedFiles: names.usedFiles,
  };
}
