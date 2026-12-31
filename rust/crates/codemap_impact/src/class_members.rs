//! Which members of other classes a member stands in for.

use std::cell::RefCell;
use std::rc::Rc;

use indexmap::{IndexMap, IndexSet};
use rusqlite::{Connection, params};
use rustc_hash::FxHashMap;

use crate::go_types;
use crate::sql::rows;

/// A class or an interface, by the scope of its body.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct Owner {
    file_path: Rc<str>,
    class_scope: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct MemberName {
    pub(crate) name: String,
    pub(crate) is_private: bool,
    pub(crate) is_static: bool,
}

impl MemberName {
    /// `#save` is one character longer in the code than its name.
    pub(crate) fn new(name: &str, columns: u32, signature: &str) -> Self {
        let rest = signature
            .strip_prefix("private ")
            .or_else(|| signature.strip_prefix("protected "))
            .unwrap_or(signature);
        Self {
            name: name.to_owned(),
            is_private: columns == codemap_text::js::utf16_len(name) + 1,
            is_static: rest.starts_with("static "),
        }
    }
}

#[derive(Clone, Debug)]
pub struct Member {
    pub id: i64,
    pub file_path: Rc<str>,
    pub name: String,
    pub parent_name: Option<String>,
    pub line_start: u32,
}

/// What a member stands in for.
#[derive(Debug, Default)]
pub struct Replaced {
    pub members: Vec<Member>,
    /// An object of these types can have the member.
    pub types_of_object: Vec<i64>,
    /// A base in the project isn't known, so there may be more.
    pub may_replace_others: bool,
}

struct OwnerSymbol {
    id: i64,
    class_scope: i64,
    name: String,
    scope: i64,
    is_interface: bool,
}

#[derive(Default)]
struct FileMembers {
    owners: Vec<OwnerSymbol>,
    members: FxHashMap<(i64, MemberName), Member>,
    named: FxHashMap<i64, (i64, MemberName)>,
}

impl FileMembers {
    fn owner(&self, class_scope: i64) -> Option<&OwnerSymbol> {
        self.owners.iter().find(|owner| owner.class_scope == class_scope)
    }
}

/// One `extends` or `implements`.
struct Heritage {
    is_implements: bool,
    base: Option<Owner>,
    is_in_project: bool,
}

pub struct ClassMembers<'db> {
    db: &'db Connection,
    files: RefCell<FxHashMap<Rc<str>, Rc<FileMembers>>>,
    heritage: RefCell<FxHashMap<Owner, Rc<[Heritage]>>>,
}

const SYMBOLS: &str = "
  SELECT id, name, kind, line_start, name_column_end - name_column_start, scope_local_id,
         class_scope_id, signature, parent_name
  FROM symbols
  WHERE file_path = ? AND class_scope_id IS NOT NULL
  ORDER BY id";

const HERITAGE: &str = "
  SELECT h.relation = 'implements', base.file_path, base.class_scope_id,
         h.base_file_path IS NOT NULL OR h.base_qualified_name IS '(expression)'
  FROM type_heritage h
  LEFT JOIN symbols base ON base.id = h.base_symbol_id
  WHERE h.child_file_path = ? AND h.child_class_scope_id = ?
  ORDER BY h.id";

macro_rules! child_symbol {
    () => {
        "LEFT JOIN symbols child
         ON child.name = h.child_name AND child.file_path = h.child_file_path
           AND child.scope_local_id = h.child_scope_local_id
           AND (child.class_scope_id = h.child_class_scope_id OR child.kind = 'const')"
    };
}

/// Classes that inherit the member as it is, and name an interface for it.
const HEIRS_WITH_INTERFACE: &str = concat!(
    "WITH RECURSIVE params(class_id, member) AS (SELECT ?, ?),
     heirs(id, file_path, class_scope_id) AS (
       SELECT s.id, s.file_path, s.class_scope_id
       FROM params CROSS JOIN symbols s ON s.id = params.class_id
       UNION
       SELECT child.id, h.child_file_path, h.child_class_scope_id FROM heirs
       CROSS JOIN type_heritage h
         ON h.base_symbol_id = heirs.id AND h.relation = 'extends'
       ",
    child_symbol!(),
    "
       WHERE NOT EXISTS (
         SELECT 1 FROM params CROSS JOIN symbols version
           ON version.name = params.member AND version.file_path = h.child_file_path
             AND version.class_scope_id = h.child_class_scope_id)
     )
     SELECT file_path, class_scope_id FROM heirs
     WHERE EXISTS (
       SELECT 1 FROM type_heritage h
       WHERE h.child_file_path = heirs.file_path
         AND h.child_class_scope_id = heirs.class_scope_id AND h.relation = 'implements')"
);

macro_rules! classes_below {
    () => {
        concat!(
            "WITH RECURSIVE base AS (SELECT * FROM symbols WHERE id = ?),
  below(id, file_path, class_scope_id, kind) AS (
    SELECT own.id, own.file_path, own.class_scope_id, own.kind FROM base
    CROSS JOIN symbols own ON own.name = base.parent_name AND own.file_path = base.file_path
      AND own.kind IN ('class', 'interface')
    UNION
    SELECT child.id, h.child_file_path, h.child_class_scope_id, h.child_kind FROM below
    CROSS JOIN type_heritage h ON h.base_symbol_id = below.id
    ",
            child_symbol!(),
            "
  )"
        )
    };
}

const OWN_VERSIONS: &str = concat!(
    classes_below!(),
    "
     SELECT COUNT(*) FROM (
       SELECT 1 FROM below
       WHERE kind = 'class' AND EXISTS (
         SELECT 1 FROM base CROSS JOIN symbols version ON version.name = base.name
         WHERE version.file_path = below.file_path
           AND version.class_scope_id = below.class_scope_id
           AND version.id != base.id AND version.id IS NOT below.id)
         AND NOT EXISTS (SELECT 1 FROM test_files t WHERE t.path = below.file_path)
       LIMIT ?
     )"
);

const CLASSES_WITH_CALLED_VERSION: &str = concat!(
    classes_below!(),
    "
     SELECT DISTINCT below.file_path, below.class_scope_id
     FROM below CROSS JOIN base
     CROSS JOIN symbols version ON version.name = base.name
       AND version.file_path = below.file_path
       AND version.class_scope_id = below.class_scope_id AND version.id != base.id
     WHERE EXISTS (SELECT 1 FROM calls c WHERE c.callee_symbol_id = version.id)
       AND NOT EXISTS (SELECT 1 FROM test_files t WHERE t.path = below.file_path)"
);

impl<'db> ClassMembers<'db> {
    pub fn new(db: &'db Connection) -> Self {
        Self { db, files: RefCell::default(), heritage: RefCell::default() }
    }

    /// The members of classes and interfaces above that `symbol_id` replaces.
    pub fn replaced_by(&self, file_path: &str, symbol_id: i64) -> rusqlite::Result<Replaced> {
        if codemap_text::has_go_ending(file_path) {
            return go_types::replaced_by(self.db, symbol_id);
        }
        let file = self.load(file_path)?;
        let Some((class_scope, member)) = file.named.get(&symbol_id) else {
            return Ok(Replaced { may_replace_others: true, ..Replaced::default() });
        };
        if member.is_private || member.name == "constructor" {
            return Ok(Replaced::default());
        }
        let owner = Owner { file_path: file_path.into(), class_scope: *class_scope };
        // The members of the class itself aren't above it.
        let mut pending = IndexSet::from([owner]);
        if let Some(own) = file.owner(*class_scope)
            && !own.is_interface
            && !member.is_static
        {
            let heirs = params![own.id, member.name];
            pending.extend(rows(self.db, HEIRS_WITH_INTERFACE, heirs, read_owner)?);
        }
        let mut members: IndexMap<i64, Member> = IndexMap::new();
        let mut types_of_object = IndexSet::new();
        let mut may_replace_others = false;
        let mut next = 0;
        while let Some(current) = pending.get_index(next).cloned() {
            let declarations = self.declarations(&current)?;
            for owner in &declarations {
                let file = self.load(&owner.file_path)?;
                types_of_object.extend(file.owner(owner.class_scope).map(|owner| owner.id));
            }
            if next > 0
                && let Some(found) = self.member_in(&declarations, member)?
            {
                members.insert(found.id, found);
            }
            next += 1;
            for owner in &declarations {
                for heritage in &*self.heritage_of(owner)? {
                    // A static member has nothing to do with an interface.
                    if heritage.is_implements && member.is_static {
                        continue;
                    }
                    match &heritage.base {
                        Some(base) => {
                            pending.insert(base.clone());
                        }
                        None => may_replace_others |= heritage.is_in_project,
                    }
                }
            }
        }
        Ok(Replaced {
            members: members.into_values().collect(),
            types_of_object: types_of_object.into_iter().collect(),
            may_replace_others,
        })
    }

    /// Whether more than `count` classes below have their own version.
    pub(crate) fn has_more_versions(&self, member: i64, count: u32) -> rusqlite::Result<bool> {
        let mut statement = self.db.prepare_cached(OWN_VERSIONS)?;
        let classes: u32 = statement.query_row(params![member, count + 1], |row| row.get(0))?;
        Ok(classes > count || go_types::fitting_types(self.db, member, count + 1)? > count)
    }

    /// The versions in classes below that someone calls.
    pub(crate) fn called_versions_below(
        &self,
        file_path: &str,
        symbol_id: i64,
    ) -> rusqlite::Result<Vec<Member>> {
        let file = self.load(file_path)?;
        let Some((_, member)) = file.named.get(&symbol_id).filter(|(_, name)| !name.is_private)
        else {
            return Ok(Vec::new());
        };
        let mut found = Vec::new();
        for owner in rows(self.db, CLASSES_WITH_CALLED_VERSION, [symbol_id], read_owner)? {
            found.extend(self.member_in(&self.declarations(&owner)?, member)?);
        }
        Ok(found)
    }

    fn load(&self, path: &str) -> rusqlite::Result<Rc<FileMembers>> {
        if let Some(known) = self.files.borrow().get(path) {
            return Ok(Rc::clone(known));
        }
        let file_path: Rc<str> = path.into();
        let mut loaded = FileMembers::default();
        let mut statement = self.db.prepare_cached(SYMBOLS)?;
        let mut symbols = statement.query([path])?;
        while let Some(row) = symbols.next()? {
            let (id, name, class_scope) = (row.get(0)?, row.get::<_, String>(1)?, row.get(6)?);
            let kind = row.get_ref(2)?.as_str()?;
            if matches!(kind, "class" | "interface") {
                let is_interface = kind == "interface";
                let owner = OwnerSymbol { id, class_scope, name, scope: row.get(5)?, is_interface };
                // A class expression has the scope of the class around it.
                match loaded.owners.iter_mut().find(|known| known.class_scope == class_scope) {
                    Some(known) => *known = owner,
                    None => loaded.owners.push(owner),
                }
                continue;
            }
            let member = MemberName::new(&name, row.get(4)?, row.get_ref(7)?.as_str()?);
            loaded.named.insert(id, (class_scope, member.clone()));
            let key = (class_scope, member);
            // The last overload has the body. A setter is never what is called.
            if kind != "setter" || !loaded.members.contains_key(&key) {
                let member = Member {
                    id,
                    file_path: Rc::clone(&file_path),
                    name,
                    parent_name: row.get(8)?,
                    line_start: row.get(3)?,
                };
                loaded.members.insert(key, member);
            }
        }
        let loaded = Rc::new(loaded);
        self.files.borrow_mut().insert(file_path, Rc::clone(&loaded));
        Ok(loaded)
    }

    fn heritage_of(&self, owner: &Owner) -> rusqlite::Result<Rc<[Heritage]>> {
        if let Some(known) = self.heritage.borrow().get(owner) {
            return Ok(Rc::clone(known));
        }
        let child = params![&*owner.file_path, owner.class_scope];
        let read: Rc<[_]> = rows(self.db, HERITAGE, child, |row| {
            let (file, class_scope): (Option<String>, _) = (row.get(1)?, row.get(2)?);
            let base = file
                .zip(class_scope)
                .map(|(file, class_scope)| Owner { file_path: file.into(), class_scope });
            Ok(Heritage { is_implements: row.get(0)?, base, is_in_project: row.get(3)? })
        })?
        .into();
        self.heritage.borrow_mut().insert(owner.clone(), Rc::clone(&read));
        Ok(read)
    }

    /// Interfaces with one name in one scope are one type, also with a class.
    fn declarations(&self, owner: &Owner) -> rusqlite::Result<Vec<Owner>> {
        let file = self.load(&owner.file_path)?;
        let mut found = vec![owner.clone()];
        if let Some(own) = file.owner(owner.class_scope) {
            let others = file.owners.iter().filter(|other| {
                other.class_scope != own.class_scope
                    && other.name == own.name
                    && other.scope == own.scope
                    && (other.is_interface || own.is_interface)
            });
            found.extend(others.map(|other| Owner {
                file_path: Rc::clone(&owner.file_path),
                class_scope: other.class_scope,
            }));
        }
        Ok(found)
    }

    fn member_in(
        &self,
        declarations: &[Owner],
        member: &MemberName,
    ) -> rusqlite::Result<Option<Member>> {
        for owner in declarations {
            let file = self.load(&owner.file_path)?;
            if let Some(found) = file.members.get(&(owner.class_scope, member.clone())) {
                return Ok(Some(found.clone()));
            }
        }
        Ok(None)
    }
}

fn read_owner(row: &rusqlite::Row) -> rusqlite::Result<Owner> {
    Ok(Owner { file_path: row.get::<_, String>(0)?.into(), class_scope: row.get(1)? })
}
