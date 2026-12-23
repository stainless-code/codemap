import type { CodemapDatabase } from "../db";

interface ClassSymbol {
  id: number;
  file_path: string;
  name: string;
  kind: string;
  line_start: number;
  name_column_start: number;
  name_column_end: number;
  scope_local_id: number;
  class_scope_id: number;
  signature: string;
}

type Member = Pick<ClassSymbol, "id" | "file_path">;

interface ThisCall {
  file_path: string;
  column_start: number;
  column_end: number;
  this_class_scope_id: number | null;
  this_is_static: number;
}

interface MemberName {
  name: string;
  /** `#save` and `save` are two members. */
  isPrivate: boolean;
  isStatic: boolean;
}

export interface ClassMembers {
  /** The member that `this.name()` or `super.name()` leads to. */
  calledThroughThis(
    call: ThisCall,
    receiver: "this" | "super",
    name: string,
  ): Member | undefined;
}

const STATIC_SIGNATURE = /^(?:(?:private|protected) )?static /;

const isPrivateName = (name: string, start: number, end: number): boolean =>
  end - start === name.length + 1;

const memberKey = (scopeId: number, member: MemberName): string =>
  `${scopeId}|${member.isStatic}|${member.isPrivate}|${member.name}`;

export function createClassMembers(db: CodemapDatabase): ClassMembers {
  const symbolsOfFile = db.query<ClassSymbol>(
    `SELECT id, file_path, name, kind, line_start, name_column_start, name_column_end,
            scope_local_id, class_scope_id, signature
     FROM symbols WHERE file_path = ? AND class_scope_id IS NOT NULL ORDER BY id`,
  );
  const baseOf = db.query<{ file_path: string; class_scope_id: number }>(
    `SELECT base.file_path, base.class_scope_id
     FROM type_heritage h
     JOIN symbols base ON base.id = h.base_symbol_id
     WHERE h.child_file_path = ? AND h.child_name = ? AND h.child_line_start = ?
       AND h.child_scope_local_id = ? AND h.relation = 'extends'
       AND base.kind = 'class' AND base.class_scope_id IS NOT NULL`,
  );
  const files = new Map<
    string,
    { classes: Map<number, ClassSymbol>; members: Map<string, Member> }
  >();

  const load = (path: string) => {
    const known = files.get(path);
    if (known) return known;
    const classes = new Map<number, ClassSymbol>();
    const members = new Map<string, Member>();
    for (const symbol of symbolsOfFile.all(path)) {
      if (symbol.kind === "class") {
        classes.set(symbol.class_scope_id, symbol);
        continue;
      }
      const key = memberKey(symbol.class_scope_id, {
        name: symbol.name,
        isPrivate: isPrivateName(
          symbol.name,
          symbol.name_column_start,
          symbol.name_column_end,
        ),
        isStatic: STATIC_SIGNATURE.test(symbol.signature),
      });
      // The last overload has the body. A setter is never what is called.
      if (symbol.kind !== "setter" || !members.has(key)) {
        members.set(key, { id: symbol.id, file_path: path });
      }
    }
    const loaded = { classes, members };
    files.set(path, loaded);
    return loaded;
  };

  const base = (path: string, scopeId: number) => {
    const owner = load(path).classes.get(scopeId);
    return (
      owner &&
      (baseOf.get(path, owner.name, owner.line_start, owner.scope_local_id) ??
        undefined)
    );
  };

  return {
    calledThroughThis(call, receiver, name) {
      if (call.this_class_scope_id === null) return undefined;
      const member: MemberName = {
        name,
        isPrivate: isPrivateName(name, call.column_start, call.column_end),
        isStatic: call.this_is_static === 1,
      };
      const seen = new Set<string>();
      let owner =
        receiver === "super"
          ? base(call.file_path, call.this_class_scope_id)
          : {
              file_path: call.file_path,
              class_scope_id: call.this_class_scope_id,
            };
      while (owner) {
        const { file_path, class_scope_id } = owner;
        const visited = `${file_path}|${class_scope_id}`;
        if (seen.has(visited)) return undefined;
        seen.add(visited);
        const found = load(file_path).members.get(
          memberKey(class_scope_id, member),
        );
        if (found) return found;
        if (member.isPrivate) return undefined;
        owner = base(file_path, class_scope_id);
      }
      return undefined;
    },
  };
}
