import type { CodemapDatabase } from "../db";

interface MemberSymbol {
  id: number;
  file_path: string;
  name: string;
  kind: string;
  line_start: number;
  name_column_start: number;
  name_column_end: number;
  scope_local_id: number;
  class_scope_id: number | null;
  signature: string;
  parent_name: string | null;
  type_name: string | null;
}

/** A declaration with a type that can be followed. */
export type TypedSymbol = Pick<
  MemberSymbol,
  "id" | "file_path" | "scope_local_id" | "type_name"
>;

export interface Member extends TypedSymbol {
  name: string;
  parent_name: string | null;
  line_start: number;
}

/** A class or interface, found by the scope of its body. */
export interface Owner {
  file_path: string;
  class_scope_id: number;
}

export interface MemberName {
  name: string;
  /** `#save` and `save` are two members. */
  isPrivate: boolean;
  isStatic: boolean;
}

interface Heritage {
  relation: string;
  base_simple_name: string;
  base_qualified_name: string | null;
  base_file_path: string | null;
  base_scope_id: number | null;
}

interface OwnerSymbol extends Owner {
  id: number;
  name: string;
  kind: string;
  line_start: number;
  scope_local_id: number;
}

interface FileMembers {
  owners: Map<number, OwnerSymbol>;
  members: Map<string, Member>;
  typed: Map<number, TypedSymbol>;
  named: Map<number, { owner: Owner; member: MemberName }>;
}

export interface ClassMembers {
  /** The class or interface that this symbol declares. */
  ownerOf(filePath: string, symbolId: number): OwnerSymbol | undefined;
  /** A class or interface declared next to a value with the same name. */
  ownerNamed(
    filePath: string,
    name: string,
    scopeLocalId: number,
  ): OwnerSymbol | undefined;
  typedSymbol(filePath: string, symbolId: number): TypedSymbol | undefined;
  /** The member of the class, or of the nearest one above that has it. */
  find(owner: Owner, member: MemberName): Member | undefined;
  findAbove(owner: Owner, member: MemberName): Member | undefined;
  /** Members of base classes and interfaces that this member stands in for. */
  replacedBy(filePath: string, symbolId: number): Member[];
}

const STATIC_SIGNATURE = /^(?:(?:private|protected) )?static /;

export const isPrivateName = (
  name: string,
  start: number,
  end: number,
): boolean => end - start === name.length + 1;

/** Overloads, and a getter with its setter, are one member and share this. */
export const memberNameOf = (
  symbol: Pick<
    MemberSymbol,
    "name" | "name_column_start" | "name_column_end" | "signature"
  >,
): MemberName => ({
  name: symbol.name,
  isPrivate: isPrivateName(
    symbol.name,
    symbol.name_column_start,
    symbol.name_column_end,
  ),
  isStatic: STATIC_SIGNATURE.test(symbol.signature),
});

const memberKey = (scopeId: number, member: MemberName): string =>
  `${scopeId}|${member.isStatic}|${member.isPrivate}|${member.name}`;

const ownerKey = (owner: Owner): string =>
  `${owner.file_path}|${owner.class_scope_id}`;

export function createClassMembers(
  db: CodemapDatabase,
  /** Called with a file whose content, or whose imports of `name`, decide. */
  onRead: (filePath: string, importedName?: string) => void = () => {},
): ClassMembers {
  const symbolsOfFile = db.query<MemberSymbol>(
    `SELECT id, file_path, name, kind, line_start, name_column_start, name_column_end,
            scope_local_id, class_scope_id, signature, parent_name, type_name
     FROM symbols
     WHERE file_path = ? AND (class_scope_id IS NOT NULL OR type_name IS NOT NULL)
     ORDER BY id`,
  );
  const heritageOf = db.query<Heritage>(
    `SELECT h.relation, h.base_simple_name, h.base_qualified_name, base.file_path AS base_file_path,
            base.class_scope_id AS base_scope_id
     FROM type_heritage h
     LEFT JOIN symbols base ON base.id = h.base_symbol_id
     WHERE h.child_file_path = ? AND h.child_name = ? AND h.child_line_start = ?
       AND h.child_scope_local_id = ?
     ORDER BY h.id`,
  );
  const files = new Map<string, FileMembers>();
  const heritage = new Map<string, Heritage[]>();

  const load = (path: string): FileMembers => {
    onRead(path);
    const known = files.get(path);
    if (known) return known;
    const loaded: FileMembers = {
      owners: new Map(),
      members: new Map(),
      typed: new Map(),
      named: new Map(),
    };
    for (const symbol of symbolsOfFile.all(path)) {
      const { id, name, kind, class_scope_id, scope_local_id } = symbol;
      const typed: TypedSymbol = {
        id,
        file_path: path,
        scope_local_id,
        type_name: symbol.type_name,
      };
      if (symbol.type_name !== null) loaded.typed.set(id, typed);
      if (class_scope_id === null) continue;
      const owner = { file_path: path, class_scope_id };
      if (kind === "class" || kind === "interface") {
        loaded.owners.set(class_scope_id, {
          ...owner,
          id,
          name,
          kind,
          line_start: symbol.line_start,
          scope_local_id,
        });
        continue;
      }
      const member = memberNameOf(symbol);
      loaded.named.set(id, { owner, member });
      const key = memberKey(class_scope_id, member);
      // The last overload has the body. A setter is never what is called.
      if (kind !== "setter" || !loaded.members.has(key)) {
        loaded.members.set(key, {
          ...typed,
          name,
          parent_name: symbol.parent_name,
          line_start: symbol.line_start,
        });
      }
    }
    files.set(path, loaded);
    return loaded;
  };

  const heritageRows = (owner: OwnerSymbol): Heritage[] => {
    const key = ownerKey(owner);
    let rows = heritage.get(key);
    if (rows === undefined) {
      rows = heritageOf.all(
        owner.file_path,
        owner.name,
        owner.line_start,
        owner.scope_local_id,
      );
      heritage.set(key, rows);
    }
    for (const row of rows) {
      const written = row.base_qualified_name ?? row.base_simple_name;
      onRead(owner.file_path, written.split(".")[0]);
    }
    return rows;
  };

  /** Interfaces with one name in one scope are one type, also with a class. */
  const declarations = (owner: Owner): OwnerSymbol[] => {
    const { owners } = load(owner.file_path);
    const own = owners.get(owner.class_scope_id);
    if (own === undefined) return [];
    const others = [...owners.values()].filter(
      (other) =>
        other !== own &&
        other.name === own.name &&
        other.scope_local_id === own.scope_local_id &&
        (other.kind === "interface" || own.kind === "interface"),
    );
    return [own, ...others];
  };

  const above = (
    owner: Owner,
    relations: readonly string[],
  ): (Owner | undefined)[] =>
    declarations(owner).flatMap((declaration) =>
      heritageRows(declaration)
        .filter((row) => relations.includes(row.relation))
        .map((row) =>
          row.base_file_path !== null && row.base_scope_id !== null
            ? {
                file_path: row.base_file_path,
                class_scope_id: row.base_scope_id,
              }
            : undefined,
        ),
    );

  const ownMember = (owner: Owner, member: MemberName): Member | undefined => {
    const { members } = load(owner.file_path);
    // A class expression has members but no declaration.
    for (const { class_scope_id } of [owner, ...declarations(owner)]) {
      const found = members.get(memberKey(class_scope_id, member));
      if (found) return found;
    }
    return undefined;
  };

  const search = (
    owner: Owner,
    member: MemberName,
    seen: Set<string>,
  ): Member | undefined => {
    const key = ownerKey(owner);
    if (seen.has(key)) return undefined;
    seen.add(key);
    return ownMember(owner, member) ?? searchAbove(owner, member, seen);
  };

  const searchAbove = (
    owner: Owner,
    member: MemberName,
    seen: Set<string>,
  ): Member | undefined => {
    if (member.isPrivate) return undefined;
    for (const base of above(owner, ["extends"])) {
      const found = base && search(base, member, seen);
      if (found) return found;
    }
    return undefined;
  };

  return {
    ownerOf(filePath, symbolId) {
      for (const owner of load(filePath).owners.values()) {
        if (owner.id === symbolId) return owner;
      }
      return undefined;
    },
    ownerNamed(filePath, name, scopeLocalId) {
      for (const owner of load(filePath).owners.values()) {
        if (owner.name === name && owner.scope_local_id === scopeLocalId) {
          return owner;
        }
      }
      return undefined;
    },
    typedSymbol: (filePath, symbolId) => load(filePath).typed.get(symbolId),
    find: (owner, member) => search(owner, member, new Set()),
    findAbove: (owner, member) => searchAbove(owner, member, new Set()),
    replacedBy(filePath, symbolId) {
      const named = load(filePath).named.get(symbolId);
      if (named === undefined || named.member.isPrivate) return [];
      const { owner, member } = named;
      const relations = member.isStatic
        ? ["extends"]
        : ["extends", "implements"];
      const replaced = new Map<number, Member>();
      const seen = new Set<string>();
      const pending = [owner];
      for (const current of pending) {
        const key = ownerKey(current);
        if (seen.has(key)) continue;
        seen.add(key);
        if (current !== owner) {
          const found = ownMember(current, member);
          if (found) replaced.set(found.id, found);
        }
        for (const base of above(current, relations)) {
          if (base) pending.push(base);
        }
      }
      return [...replaced.values()];
    },
  };
}
