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
  value_type: string | null;
}

export type TypedSymbol = Pick<
  MemberSymbol,
  "id" | "file_path" | "scope_local_id" | "value_type"
>;

export interface Member extends TypedSymbol {
  name: string;
  kind: string;
  parent_name: string | null;
  line_start: number;
}

export interface Owner {
  file_path: string;
  class_scope_id: number;
}

export interface MemberName {
  name: string;
  isPrivate: boolean;
  isStatic: boolean;
}

interface Heritage {
  relation: string;
  base_simple_name: string;
  base_qualified_name: string | null;
  base_file_path: string | null;
  base_scope_id: number | null;
  is_in_project: number;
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

export interface ReplacedMembers {
  members: readonly Member[];
  typesOfObject: ReadonlySet<number>;
  mayReplaceOthers: boolean;
}

export interface ClassMembers {
  ownerOf(filePath: string, symbolId: number): OwnerSymbol | undefined;
  symbolIdOf(owner: Owner): number | undefined;
  ownerNamed(
    filePath: string,
    name: string,
    scopeLocalId: number,
  ): OwnerSymbol | undefined;
  typedSymbol(filePath: string, symbolId: number): TypedSymbol | undefined;
  find(owner: Owner, member: MemberName): Member | undefined;
  findAbove(owner: Owner, member: MemberName): Member | undefined;
  replacedBy(filePath: string, symbolId: number): ReplacedMembers;
  hasMoreVersionsOutsideTests(memberId: number, count: number): boolean;
  calledVersionsBelow(filePath: string, symbolId: number): Member[];
}

const STATIC_SIGNATURE = /^(?:(?:private|protected) )?static /;

export const isPrivateName = (
  name: string,
  start: number,
  end: number,
): boolean => end - start === name.length + 1;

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

const CHILD_SYMBOL_SQL = `LEFT JOIN symbols child
         ON child.name = h.child_name AND child.file_path = h.child_file_path
           AND child.scope_local_id = h.child_scope_local_id
           AND (child.class_scope_id = h.child_class_scope_id OR child.kind = 'const')`;

const CLASSES_BELOW_SQL = `
  WITH RECURSIVE base AS (SELECT * FROM symbols WHERE id = ?),
  below(id, file_path, class_scope_id, kind) AS (
    SELECT own.id, own.file_path, own.class_scope_id, own.kind FROM base
    CROSS JOIN symbols own ON own.name = base.parent_name AND own.file_path = base.file_path
      AND own.kind IN ('class', 'interface')
    UNION
    SELECT child.id, h.child_file_path, h.child_class_scope_id, h.child_kind FROM below
    CROSS JOIN type_heritage h ON h.base_symbol_id = below.id
    ${CHILD_SYMBOL_SQL}
  )`;

export function createClassMembers(
  db: CodemapDatabase,
  onRead: (filePath: string, importedName?: string) => void = () => {},
): ClassMembers {
  const symbolsOfFile = db.query<MemberSymbol>(
    `SELECT id, file_path, name, kind, line_start, name_column_start, name_column_end,
            scope_local_id, class_scope_id, signature, parent_name, value_type
     FROM symbols
     WHERE file_path = ? AND (class_scope_id IS NOT NULL OR value_type IS NOT NULL)
     ORDER BY id`,
  );
  const heritageOf = db.query<Heritage>(
    `SELECT h.relation, h.base_simple_name, h.base_qualified_name, base.file_path AS base_file_path,
            base.class_scope_id AS base_scope_id,
            h.base_file_path IS NOT NULL OR h.base_qualified_name IS '(expression)' AS is_in_project
     FROM type_heritage h
     LEFT JOIN symbols base ON base.id = h.base_symbol_id
     WHERE h.child_file_path = ? AND h.child_class_scope_id = ?
     ORDER BY h.id`,
  );
  const heirsWithInterface = db.query<Owner>(
    `WITH RECURSIVE params(class_id, member) AS (SELECT ?, ?),
     heirs(id, file_path, class_scope_id) AS (
       SELECT s.id, s.file_path, s.class_scope_id
       FROM params CROSS JOIN symbols s ON s.id = params.class_id
       UNION
       SELECT child.id, h.child_file_path, h.child_class_scope_id FROM heirs
       CROSS JOIN type_heritage h
         ON h.base_symbol_id = heirs.id AND h.relation = 'extends'
       ${CHILD_SYMBOL_SQL}
       WHERE NOT EXISTS (
         SELECT 1 FROM params CROSS JOIN symbols version
           ON version.name = params.member AND version.file_path = h.child_file_path
             AND version.class_scope_id = h.child_class_scope_id)
     )
     SELECT file_path, class_scope_id FROM heirs
     WHERE EXISTS (
       SELECT 1 FROM type_heritage h
       WHERE h.child_file_path = heirs.file_path
         AND h.child_class_scope_id = heirs.class_scope_id AND h.relation = 'implements')`,
  );
  const ownVersions = db.query<{ classes: number }>(
    `${CLASSES_BELOW_SQL}
     SELECT COUNT(*) AS classes FROM (
       SELECT 1 FROM below
       WHERE kind = 'class' AND EXISTS (
         SELECT 1 FROM base CROSS JOIN symbols version ON version.name = base.name
         WHERE version.file_path = below.file_path
           AND version.class_scope_id = below.class_scope_id
           AND version.id != base.id AND version.id IS NOT below.id)
         AND NOT EXISTS (SELECT 1 FROM test_files t WHERE t.path = below.file_path)
       LIMIT ?
     )`,
  );
  const classesWithCalledVersion = db.query<Owner>(
    `${CLASSES_BELOW_SQL}
     SELECT DISTINCT below.file_path, below.class_scope_id
     FROM below CROSS JOIN base
     CROSS JOIN symbols version ON version.name = base.name
       AND version.file_path = below.file_path
       AND version.class_scope_id = below.class_scope_id AND version.id != base.id
     WHERE EXISTS (SELECT 1 FROM calls c WHERE c.callee_symbol_id = version.id)
       AND NOT EXISTS (SELECT 1 FROM test_files t WHERE t.path = below.file_path)`,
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
        value_type: symbol.value_type,
      };
      if (symbol.value_type !== null) loaded.typed.set(id, typed);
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
      const before = loaded.members.get(key);
      if (kind !== "setter" || before === undefined) {
        const isOverload = kind === "method" && before?.kind === "method";
        loaded.members.set(key, {
          ...typed,
          ...(isOverload && { value_type: null }),
          name,
          kind,
          parent_name: symbol.parent_name,
          line_start: symbol.line_start,
        });
      }
    }
    files.set(path, loaded);
    return loaded;
  };

  const heritageRows = (owner: Owner): Heritage[] => {
    const key = ownerKey(owner);
    let rows = heritage.get(key);
    if (rows === undefined) {
      rows = heritageOf.all(owner.file_path, owner.class_scope_id);
      heritage.set(key, rows);
    }
    for (const row of rows) {
      const written = row.base_qualified_name ?? row.base_simple_name;
      onRead(owner.file_path, written.split(".")[0]);
    }
    return rows;
  };

  /** Interfaces with one name in one scope are one type, also with a class. */
  const declarations = (owner: Owner): [Owner, ...Owner[]] => {
    const { owners } = load(owner.file_path);
    const own = owners.get(owner.class_scope_id);
    if (own === undefined) return [owner];
    const others = [...owners.values()].filter(
      (other) =>
        other !== own &&
        other.name === own.name &&
        other.scope_local_id === own.scope_local_id &&
        (other.kind === "interface" || own.kind === "interface"),
    );
    return [own, ...others];
  };

  const heritageAbove = (
    owner: Owner,
    relations: readonly string[],
  ): Heritage[] =>
    declarations(owner).flatMap((declaration) =>
      heritageRows(declaration).filter(({ relation }) =>
        relations.includes(relation),
      ),
    );

  const baseOf = ({
    base_file_path,
    base_scope_id,
  }: Heritage): Owner | undefined =>
    base_file_path !== null && base_scope_id !== null
      ? { file_path: base_file_path, class_scope_id: base_scope_id }
      : undefined;

  const ownMember = (owner: Owner, member: MemberName): Member | undefined => {
    const { members } = load(owner.file_path);
    const [found, ...others] = declarations(owner).flatMap(
      ({ class_scope_id }) =>
        members.get(memberKey(class_scope_id, member)) ?? [],
    );
    const isOverload = found?.kind === "method" && others.length > 0;
    return isOverload ? { ...found, value_type: null } : found;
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
    for (const row of heritageAbove(owner, ["extends"])) {
      const base = baseOf(row);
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
    symbolIdOf: ({ file_path, class_scope_id }) =>
      load(file_path).owners.get(class_scope_id)?.id,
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
      const { named: namedMembers, owners } = load(filePath);
      const named = namedMembers.get(symbolId);
      const typesOfObject = new Set<number>();
      if (named?.member.isPrivate || named?.member.name === "constructor") {
        return { members: [], typesOfObject, mayReplaceOthers: false };
      }
      if (named === undefined) {
        return { members: [], typesOfObject, mayReplaceOthers: true };
      }
      const { owner, member } = named;
      const relations = member.isStatic
        ? ["extends"]
        : ["extends", "implements"];
      const replaced = new Map<number, Member>();
      const seen = new Set<string>();
      const pending: Owner[] = [owner];
      const own = owners.get(owner.class_scope_id);
      if (own?.kind === "class" && !member.isStatic) {
        pending.push(...heirsWithInterface.all(own.id, member.name));
      }
      let mayReplaceOthers = false;
      for (const current of pending) {
        const key = ownerKey(current);
        if (seen.has(key)) continue;
        seen.add(key);
        for (const { file_path, class_scope_id } of declarations(current)) {
          const id = load(file_path).owners.get(class_scope_id)?.id;
          if (id !== undefined) typesOfObject.add(id);
        }
        const found =
          current === owner ? undefined : ownMember(current, member);
        if (found) replaced.set(found.id, found);
        for (const row of heritageAbove(current, relations)) {
          const base = baseOf(row);
          if (base) pending.push(base);
          else mayReplaceOthers ||= row.is_in_project === 1;
        }
      }
      return {
        members: [...replaced.values()],
        typesOfObject,
        mayReplaceOthers,
      };
    },
    hasMoreVersionsOutsideTests: (memberId, count) =>
      ownVersions.get(memberId, count + 1)!.classes > count,
    calledVersionsBelow(filePath, symbolId) {
      const named = load(filePath).named.get(symbolId);
      if (!named || named.member.isPrivate) return [];
      return classesWithCalledVersion
        .all(symbolId)
        .flatMap((owner) => ownMember(owner, named.member) ?? []);
    },
  };
}
