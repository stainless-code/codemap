use std::collections::hash_map::Entry;
use std::rc::Rc;

use rusqlite::{Connection, Statement};
use rustc_hash::{FxHashMap, FxHashSet};

use codemap_text::OutsideBase;

use super::ancestors::Ancestor;
use super::java::JavaMember;
use super::value_types::{TypeId, ValueTypes};
use crate::index::{Index, is_global_augmentation};
use crate::sql::Columns;
use crate::texts::{File, Name, Texts};

/// A class or an interface, by the scope of its body.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) struct Owner {
    pub(super) file: File,
    pub(super) scope: u32,
}

/// A symbol with what is known about its value.
#[derive(Clone, Copy, Debug)]
pub(super) struct Typed {
    pub(super) id: i64,
    pub(super) file: File,
    pub(super) scope: u32,
    pub(super) value_type: Option<TypeId>,
}

#[derive(Clone, Copy, Debug)]
pub(super) struct Member {
    pub(super) typed: Typed,
    pub(super) is_method: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) struct MemberName {
    pub(super) name: Name,
    pub(super) is_private: bool,
    pub(super) is_static: bool,
}

struct OwnerSymbol {
    owner: Owner,
    id: i64,
    name: Name,
    /// The scope that declares it.
    scope: u32,
    is_interface: bool,
    is_global: bool,
}

#[derive(Default)]
struct FileMembers {
    /// In the order of the file. The three maps have their places in it.
    owners: Vec<OwnerSymbol>,
    by_owner: FxHashMap<Owner, usize>,
    by_id: FxHashMap<i64, usize>,
    by_name: FxHashMap<(Name, u32), Vec<usize>>,
    members: FxHashMap<(u32, MemberName), Member>,
    typed: FxHashMap<i64, Typed>,
    /// Of a file in Java, by the scope of the type: fields and all overloads.
    java: FxHashMap<(u32, Name), Vec<JavaMember>>,
    java_types: FxHashMap<u32, JavaType>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum JavaType {
    Class,
    Interface,
    /// They have a base that nobody writes.
    Enum,
    Record,
}

/// What a type of Java extends and implements.
pub(super) struct JavaBases {
    pub(super) known: Vec<Owner>,
    /// Of a library.
    pub(super) has_outside: bool,
    pub(super) is_class_outside: bool,
}

/// One `extends` or `implements`.
pub(super) struct Heritage {
    /// What an import can name of the clause: `a` in `a.B`, and also `a.b` in
    /// `a.b.C` in Python. Whoever reads the row depends on it.
    written: Vec<Name>,
    pub(super) is_extends: bool,
    base: Option<Owner>,
    /// In Python, one that isn't a class of the project.
    outside: Option<(Name, OutsideBase)>,
}

impl Heritage {
    pub(super) fn ancestor(&self) -> Option<Ancestor> {
        let outside = || self.outside.map(|(name, base)| Ancestor::Outside(name, base));
        self.base.map(Ancestor::Own).or_else(outside)
    }
}

const SYMBOLS: &str = "
    SELECT id, name, kind, name_column_end - name_column_start, scope_local_id,
           class_scope_id, signature, value_type
    FROM symbols
    WHERE file_path = ? AND (class_scope_id IS NOT NULL OR value_type IS NOT NULL)
    ORDER BY id";

/// `, "or"` as a step: the value may be something else.
fn is_certain(value_type: &str) -> bool {
    !value_type.contains(r#","or"]"#) && !value_type.contains(r#","or",""#)
}

const HERITAGE: &str = "
    SELECT h.relation = 'extends', COALESCE(h.base_qualified_name, h.base_simple_name),
           base.file_path, base.class_scope_id, h.child_class_scope_id,
           IIF(base.class_scope_id IS NULL, (
             SELECT p.source FROM import_specifiers p
             WHERE p.file_path = h.child_file_path AND p.local_name = substr(
               ifnull(h.base_qualified_name, h.base_simple_name), 1,
               instr(ifnull(h.base_qualified_name, h.base_simple_name) || '.', '.') - 1)
             ORDER BY p.id LIMIT 1
           ), NULL)
    FROM type_heritage h LEFT JOIN symbols base ON base.id = h.base_symbol_id
    WHERE h.child_file_path = ? AND h.child_class_scope_id IS NOT NULL
    ORDER BY h.id";

pub(super) struct ClassMembers<'a> {
    index: &'a Index,
    pub(super) texts: &'a mut Texts,
    symbols: Statement<'a>,
    heritage_rows: Statement<'a>,
    files: FxHashMap<File, Rc<FileMembers>>,
    /// Of all classes in a file.
    heritage: FxHashMap<File, FxHashMap<u32, Rc<[Heritage]>>>,
    pub(super) value_types: ValueTypes,
    pub(super) reads: Reads,
    pub(super) orders: FxHashMap<Owner, Rc<[Ancestor]>>,
}

/// Which files each file's calls depend on.
pub(super) struct Reads {
    by_file: FxHashMap<File, FxHashSet<File>>,
    reader: Option<File>,
    /// The files that `reader` depends on.
    current: FxHashSet<File>,
}

impl Reads {
    pub(super) fn start(&mut self, file: File) {
        if self.reader == Some(file) {
            return;
        }
        self.stop();
        self.current = self.by_file.remove(&file).unwrap_or_default();
        self.reader = Some(file);
    }

    pub(super) fn stop(&mut self) {
        if let Some(reader) = self.reader.take() {
            self.by_file.insert(reader, std::mem::take(&mut self.current));
        }
    }

    pub(super) fn add(&mut self, file: File) {
        self.current.insert(file);
    }

    /// Also the file that an imported name comes from.
    pub(super) fn add_name(&mut self, index: &Index, file: File, name: Name) {
        self.add(file);
        let import = index.imports.named(file, name);
        if let Some(target) = import.and_then(|import| index.imports.target_of(file, import)) {
            self.add(target);
        }
    }

    pub(super) fn into_sorted(mut self) -> Vec<(File, Vec<File>)> {
        self.stop();
        let mut all: Vec<_> = self
            .by_file
            .into_iter()
            .map(|(file, reads)| {
                let mut reads: Vec<_> = reads.into_iter().collect();
                reads.sort_unstable();
                (file, reads)
            })
            .collect();
        all.sort_unstable_by_key(|&(file, _)| file);
        all
    }
}

impl<'a> ClassMembers<'a> {
    pub(super) fn new(
        db: &'a Connection,
        index: &'a Index,
        texts: &'a mut Texts,
    ) -> rusqlite::Result<Self> {
        Ok(Self {
            index,
            texts,
            symbols: db.prepare(SYMBOLS)?,
            heritage_rows: db.prepare(HERITAGE)?,
            files: FxHashMap::default(),
            heritage: FxHashMap::default(),
            value_types: ValueTypes::default(),
            reads: Reads {
                by_file: FxHashMap::default(),
                reader: None,
                current: FxHashSet::default(),
            },
            orders: FxHashMap::default(),
        })
    }

    pub(super) fn owner_of(&mut self, file: File, id: i64) -> rusqlite::Result<Option<Owner>> {
        let members = self.load(file)?;
        Ok(members.by_id.get(&id).map(|&place| members.owners[place].owner))
    }

    pub(super) fn owner_named(
        &mut self,
        file: File,
        name: Name,
        scope: u32,
    ) -> rusqlite::Result<Option<(Owner, i64)>> {
        let members = self.load(file)?;
        Ok(members.owners_named(name, scope).next().map(|symbol| (symbol.owner, symbol.id)))
    }

    pub(super) fn symbol_of(&mut self, owner: Owner) -> rusqlite::Result<Option<i64>> {
        Ok(self.load(owner.file)?.symbol_of(owner).map(|symbol| symbol.id))
    }

    pub(super) fn typed(&mut self, file: File, id: i64) -> rusqlite::Result<Option<Typed>> {
        Ok(self.load(file)?.typed.get(&id).copied())
    }

    /// The member of a class or of the nearest base that has it.
    pub(super) fn find(
        &mut self,
        owner: Owner,
        name: MemberName,
    ) -> rusqlite::Result<Option<Member>> {
        if self.index.python.has(owner.file) {
            return self.find_in_order(owner, name, false);
        }
        self.search(owner, name, &mut FxHashSet::default())
    }

    /// Only from the bases, as `super.name` does.
    pub(super) fn find_above(
        &mut self,
        owner: Owner,
        name: MemberName,
    ) -> rusqlite::Result<Option<Member>> {
        if self.index.python.has(owner.file) {
            return self.find_in_order(owner, name, true);
        }
        self.search_above(owner, name, &mut FxHashSet::default())
    }

    pub(super) fn own_member(
        &mut self,
        owner: Owner,
        name: MemberName,
    ) -> rusqlite::Result<Option<Member>> {
        Ok(self.load(owner.file)?.own_member(owner, name))
    }

    fn search(
        &mut self,
        owner: Owner,
        name: MemberName,
        seen: &mut FxHashSet<Owner>,
    ) -> rusqlite::Result<Option<Member>> {
        if !seen.insert(owner) {
            return Ok(None);
        }
        let members = self.load(owner.file)?;
        match members.own_member(owner, name) {
            Some(member) => Ok(Some(member)),
            None => self.search_above(owner, name, seen),
        }
    }

    fn search_above(
        &mut self,
        owner: Owner,
        name: MemberName,
        seen: &mut FxHashSet<Owner>,
    ) -> rusqlite::Result<Option<Member>> {
        if name.is_private {
            return Ok(None);
        }
        let declarations = self.load(owner.file)?.declarations(owner);
        let mut bases = Vec::new();
        for declaration in declarations {
            let heritage = self.heritage_of(declaration)?;
            bases.extend(heritage.iter().filter(|row| row.is_extends).filter_map(|row| row.base));
        }
        for base in bases {
            if let Some(member) = self.search(base, name, seen)? {
                return Ok(Some(member));
            }
        }
        Ok(None)
    }

    pub(super) fn java_members(
        &mut self,
        owner: Owner,
        name: Name,
    ) -> rusqlite::Result<Vec<JavaMember>> {
        Ok(self.load(owner.file)?.java.get(&(owner.scope, name)).cloned().unwrap_or_default())
    }

    pub(super) fn is_record(&mut self, owner: Owner) -> rusqlite::Result<bool> {
        Ok(self.load(owner.file)?.java_types.get(&owner.scope) == Some(&JavaType::Record))
    }

    pub(super) fn is_interface(&mut self, owner: Owner) -> rusqlite::Result<bool> {
        Ok(self.load(owner.file)?.java_types.get(&owner.scope) == Some(&JavaType::Interface))
    }

    pub(super) fn java_bases(&mut self, owner: Owner) -> rusqlite::Result<JavaBases> {
        let typ = self.load(owner.file)?.java_types.get(&owner.scope).copied();
        let written = self.heritage_of(owner)?;
        let known: Vec<_> = written.iter().filter_map(|row| row.base).collect();
        let is_hidden = matches!(typ, Some(JavaType::Enum | JavaType::Record));
        Ok(JavaBases {
            has_outside: is_hidden || known.len() < written.len(),
            is_class_outside: typ == Some(JavaType::Class)
                && written.iter().any(|row| row.is_extends && row.base.is_none()),
            known,
        })
    }

    pub(super) fn heritage_of(&mut self, owner: Owner) -> rusqlite::Result<Rc<[Heritage]>> {
        if !self.heritage.contains_key(&owner.file) {
            let mut of_file: FxHashMap<u32, Vec<Heritage>> = FxHashMap::default();
            let mut rows = self.heritage_rows.query([self.texts.path(owner.file)])?;
            while let Some(row) = rows.next()? {
                let written = row.text(1)?;
                let ends = written.match_indices('.').map(|(end, _)| end).chain([written.len()]);
                let file = row.optional_file(2, self.texts)?;
                let scope: Option<u32> = row.get(3)?;
                let base = file.zip(scope).map(|(file, scope)| Owner { file, scope });
                let source = row.optional_text(5)?;
                let outside = OutsideBase::of(source, written);
                let named = format!("{}:{written}", source.unwrap_or_default());
                let outside = (written != "object" && base.is_none())
                    .then(|| (self.texts.name(&named), outside));
                of_file.entry(row.get(4)?).or_default().push(Heritage {
                    written: ends.map(|end| self.texts.name(&written[..end])).collect(),
                    is_extends: row.get(0)?,
                    base,
                    outside,
                });
            }
            let of_file = of_file.into_iter().map(|(scope, rows)| (scope, rows.into())).collect();
            self.heritage.insert(owner.file, of_file);
        }
        let heritage = self.heritage[&owner.file].get(&owner.scope).cloned().unwrap_or_default();
        for &name in heritage.iter().flat_map(|row| &row.written) {
            self.reads.add_name(self.index, owner.file, name);
        }
        Ok(heritage)
    }

    fn load(&mut self, file: File) -> rusqlite::Result<Rc<FileMembers>> {
        self.reads.add(file);
        if let Some(known) = self.files.get(&file) {
            return Ok(Rc::clone(known));
        }
        let is_java = self.index.java.has(file);
        let mut members = FileMembers::default();
        let mut rows = self.symbols.query([self.texts.path(file)])?;
        while let Some(row) = rows.next()? {
            let id = row.get(0)?;
            let name_text = row.text(1)?;
            let kind = row.text(2)?;
            let json = row.optional_text(7)?.filter(|json| is_certain(json));
            let value_type = match json {
                Some(json) => self.value_types.parse(json, self.texts).ok(),
                None => None,
            };
            let typed = Typed { id, file, scope: row.get(4)?, value_type };
            if json.is_some() {
                members.typed.insert(id, typed);
            }
            let Some(class_scope) = row.get(5)? else { continue };
            let name = self.texts.name(name_text);
            let java_type = match kind {
                "class" => Some(JavaType::Class),
                "interface" => Some(JavaType::Interface),
                "enum" => Some(JavaType::Enum),
                "record" => Some(JavaType::Record),
                _ => None,
            };
            if let Some(typ) = java_type.filter(|_| is_java) {
                members.java_types.insert(class_scope, typ);
                continue;
            }
            if matches!(kind, "class" | "interface") {
                members.add_owner(OwnerSymbol {
                    owner: Owner { file, scope: class_scope },
                    id,
                    name,
                    scope: typed.scope,
                    is_interface: kind == "interface",
                    is_global: is_global_augmentation(row.text(6)?),
                });
                continue;
            }
            if is_java {
                let member = JavaMember::new(id, kind == "method", row.text(6)?);
                members.java.entry((class_scope, name)).or_default().push(member);
                continue;
            }
            let member_name = MemberName {
                name,
                is_private: is_private_name(name_text, row.get(3)?),
                is_static: is_static(row.text(6)?),
            };
            members.add_member((class_scope, member_name), kind, typed);
        }
        members.index_owners();
        let members = Rc::new(members);
        self.files.insert(file, Rc::clone(&members));
        Ok(members)
    }
}

impl FileMembers {
    fn add_owner(&mut self, symbol: OwnerSymbol) {
        match self.by_owner.entry(symbol.owner) {
            Entry::Occupied(known) => self.owners[*known.get()] = symbol,
            Entry::Vacant(free) => {
                free.insert(self.owners.len());
                self.owners.push(symbol);
            }
        }
    }

    fn index_owners(&mut self) {
        for (place, symbol) in self.owners.iter().enumerate() {
            self.by_id.insert(symbol.id, place);
            self.by_name.entry((symbol.name, symbol.scope)).or_default().push(place);
        }
    }

    fn owners_named(&self, name: Name, scope: u32) -> impl Iterator<Item = &OwnerSymbol> {
        let places = self.by_name.get(&(name, scope)).into_iter().flatten();
        places.map(|&place| &self.owners[place])
    }

    /// The last overload has the body. A setter is never what is called.
    fn add_member(&mut self, key: (u32, MemberName), kind: &str, mut typed: Typed) {
        let is_method = kind == "method";
        let before = self.members.get(&key);
        if kind == "setter" && before.is_some() {
            return;
        }
        if is_method && before.is_some_and(|before| before.is_method) {
            typed.value_type = None;
        }
        self.members.insert(key, Member { typed, is_method });
    }

    fn symbol_of(&self, owner: Owner) -> Option<&OwnerSymbol> {
        self.by_owner.get(&owner).map(|&place| &self.owners[place])
    }

    /// Interfaces with one name in one scope are one type, also with a class.
    fn declarations(&self, owner: Owner) -> Vec<Owner> {
        let mut declarations = vec![owner];
        if let Some(own) = self.symbol_of(owner) {
            let others = self.owners_named(own.name, own.scope).filter(|other| {
                other.owner != owner
                    && (other.is_interface || own.is_interface)
                    && other.is_global == own.is_global
            });
            declarations.extend(others.map(|other| other.owner));
        }
        declarations
    }

    fn own_member(&self, owner: Owner, name: MemberName) -> Option<Member> {
        let mut found = self
            .declarations(owner)
            .into_iter()
            .filter_map(|declaration| self.members.get(&(declaration.scope, name)));
        let mut member = *found.next()?;
        // The declarations of an interface overload each other.
        if member.is_method && found.next().is_some() {
            member.typed.value_type = None;
        }
        Some(member)
    }
}

/// The columns of `#name` include the `#`, the name doesn't.
pub(crate) fn is_private_name(name: &str, columns: i64) -> bool {
    columns == i64::from(codemap_text::js::utf16_len(name)) + 1
}

pub(crate) fn is_static(signature: &str) -> bool {
    let after_visibility =
        signature.strip_prefix("private ").or_else(|| signature.strip_prefix("protected "));
    after_visibility.unwrap_or(signature).starts_with("static ")
}
