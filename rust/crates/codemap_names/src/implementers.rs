//! Which types of Go fit which interfaces.
//!
//! Nobody writes `implements` in Go: a type fits if it has all the methods, with the same
//! parameters and results. So this compares them, and adds a row to `type_heritage` for
//! each pair. An interface that also needs methods which nobody here knows, because it
//! embeds one of another project, has no rows: nothing would be certain.

use std::rc::Rc;

use codemap_go::types::{end_of_brackets, end_of_name, has_parameters, types_in};
use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::index::{Index, PackageId};
use crate::sql::Columns;
use crate::texts::{File, Name, Texts};

const TYPES_AND_METHODS: &str = "
    SELECT s.file_path, s.id, s.name, s.kind, s.parent_name, s.signature, s.line_start
    FROM files f CROSS JOIN symbols s ON s.file_path = f.path
    WHERE f.language = 'go' AND s.scope_local_id = 0
      AND s.kind IN ('method', 'struct', 'interface', 'type')
    ORDER BY f.path, s.id";

const EMBEDDED: &str = "
    SELECT h.child_file_path, h.child_name, h.base_symbol_id,
           coalesce(h.base_qualified_name, h.base_simple_name), i.source
    FROM files f
    CROSS JOIN type_heritage h ON h.child_file_path = f.path
    LEFT JOIN import_specifiers i
      ON h.base_symbol_id IS NULL AND i.file_path = h.child_file_path
        AND i.local_name = h.base_qualified_name
    WHERE f.language = 'go' AND h.relation = 'extends' AND h.child_scope_local_id = 0";

/// Of the types that embed others. A field hides a method of the same name further down.
const FIELDS: &str = "
    SELECT DISTINCT s.file_path, s.parent_name, s.name
    FROM files f
    CROSS JOIN type_heritage h ON h.child_file_path = f.path
    CROSS JOIN symbols s ON s.file_path = h.child_file_path
    WHERE f.language = 'go' AND h.relation = 'extends' AND h.child_kind = 'struct'
      AND s.parent_name = h.child_name AND s.kind = 'property'";

const KNOWN_ROWS: &str = "
    SELECT h.id, h.child_file_path, h.child_name, h.child_line_start, h.base_symbol_id
    FROM files f CROSS JOIN type_heritage h ON h.child_file_path = f.path
    WHERE f.language = 'go' AND h.relation = 'implements'";

const ADD_ROW: &str = "
    INSERT INTO type_heritage
      (child_file_path, child_name, child_kind, child_line_start, relation,
       base_simple_name, base_file_path, base_symbol_id, resolution_kind)
    VALUES (?, ?, ?, ?, 'implements', ?, ?, ?, ?)";

/// As far as embedded types and other names of a type are followed.
const MAX_DEPTH: usize = 8;

/// The package, the name, and each method with its signature.
type Standard = (&'static str, &'static str, &'static [(&'static str, &'static str)]);

/// Interfaces of the standard library that many others embed. What they ask for never
/// changes.
const STANDARD: [Standard; 14] = [
    ("", "error", &[("Error", "()(string)")]),
    ("fmt", "Stringer", &[("String", "()(string)")]),
    ("io", "Reader", &[READ]),
    ("io", "Writer", &[WRITE]),
    ("io", "Closer", &[CLOSE]),
    ("io", "Seeker", &[SEEK]),
    ("io", "ReadWriter", &[READ, WRITE]),
    ("io", "ReadCloser", &[READ, CLOSE]),
    ("io", "WriteCloser", &[WRITE, CLOSE]),
    ("io", "ReadWriteCloser", &[READ, WRITE, CLOSE]),
    ("io", "ReadSeeker", &[READ, SEEK]),
    ("net/http", "Handler", &[("ServeHTTP", "(net/http.ResponseWriter,*net/http.Request)()")]),
    (
        "net/http",
        "ResponseWriter",
        &[("Header", "()(net/http.Header)"), WRITE, ("WriteHeader", "(int)()")],
    ),
    (
        "sort",
        "Interface",
        &[("Len", "()(int)"), ("Less", "(int,int)(bool)"), ("Swap", "(int,int)()")],
    ),
];
const READ: (&str, &str) = ("Read", "([]uint8)(int,error)");
const WRITE: (&str, &str) = ("Write", "([]uint8)(int,error)");
const CLOSE: (&str, &str) = ("Close", "()(error)");
const SEEK: (&str, &str) = ("Seek", "(int64,int)(int64,error)");

struct Type {
    id: i64,
    file: File,
    package: PackageId,
    name: Name,
    kind: Kind,
    line: u32,
    /// What it asks for depends on the type that it is made with.
    is_generic: bool,
    /// What stands behind the name of a `type A = B`.
    alias_of: Option<Rc<str>>,
    embedded: Vec<Embedded>,
    fields: Vec<Name>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Struct,
    Interface,
    Other,
}

enum Embedded {
    Own(i64),
    Standard(Vec<(Name, &'static str)>),
    Unknown,
}

#[derive(Clone)]
enum Signature {
    Written { file: File, text: Rc<str> },
    Standard(&'static str),
}

/// All that can be called on a type.
#[derive(Clone, Default)]
struct Methods {
    /// A name can stand in several files, one for each system.
    named: FxHashMap<Name, Vec<Signature>>,
    has_unknown: bool,
}

type Row = (String, String, u32, i64);

/// Leaves the rows as a new index would have them. The bases have to be there before.
pub(crate) fn resolve(
    db: &Connection,
    index: &mut Index,
    texts: &mut Texts,
) -> rusqlite::Result<()> {
    if index.go.is_empty() {
        return Ok(());
    }
    let project = Types::load(db, index, texts)?;
    let pairs = project.pairs_by_name();
    let fitting = loop {
        let mut signatures =
            Signatures { index, texts, types: &project, known: FxHashMap::default() };
        let fitting: Vec<_> =
            pairs.iter().filter(|pair| signatures.fit(&pair.wanted, &pair.given)).collect();
        let missing = index.missing();
        if missing.is_empty() {
            break fitting;
        }
        index.add(db, texts, &missing)?;
    };
    let mut wanted: FxHashMap<Row, (&Type, &Type)> = FxHashMap::default();
    for pair in fitting {
        let (one, interface) = (&project.all[pair.one], &project.all[pair.interface]);
        let path = texts.path(one.file).to_owned();
        let name = texts.name_text(one.name).to_owned();
        wanted.insert((path, name, one.line, interface.id), (one, interface));
    }
    let known: Vec<(i64, String, String, u32, Option<i64>)> = db
        .prepare(KNOWN_ROWS)?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)))?
        .collect::<Result<_, _>>()?;
    let mut delete = db.prepare("DELETE FROM type_heritage WHERE id = ?")?;
    for (id, path, name, line, base) in known {
        let is_right = base.is_some_and(|base| wanted.remove(&(path, name, line, base)).is_some());
        if !is_right {
            delete.execute([id])?;
        }
    }
    let mut new: Vec<_> = wanted.into_iter().collect();
    new.sort_unstable_by(|(one, _), (other, _)| one.cmp(other));
    let mut add = db.prepare(ADD_ROW)?;
    for ((path, name, line, base), (one, interface)) in new {
        let kind = if one.kind == Kind::Struct { "struct" } else { "type" };
        let place = if one.file == interface.file { "same-file" } else { "imported" };
        let base_name = texts.name_text(interface.name);
        let base_path = texts.path(interface.file);
        add.execute((path, name, kind, line, base_name, base_path, base, place))?;
    }
    Ok(())
}

/// A type that has the names of all methods of an interface.
struct Pair {
    one: usize,
    interface: usize,
    given: Rc<Methods>,
    wanted: Rc<Methods>,
}

struct Types {
    all: Vec<Type>,
    by_id: FxHashMap<i64, usize>,
    /// More than one if each system has its own.
    by_name: FxHashMap<(PackageId, Name), Vec<usize>>,
    methods: FxHashMap<(PackageId, Name), Vec<(Name, Signature)>>,
}

impl Types {
    fn load(db: &Connection, index: &Index, texts: &mut Texts) -> rusqlite::Result<Self> {
        let mut types = Self {
            all: Vec::new(),
            by_id: FxHashMap::default(),
            by_name: FxHashMap::default(),
            methods: FxHashMap::default(),
        };
        let mut statement = db.prepare_cached(TYPES_AND_METHODS)?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            let file = row.file(0, texts)?;
            let Some(package) = index.go.package_of(file) else { continue };
            let name = row.name(2, texts)?;
            let written = row.text(5)?;
            let kind = match row.text(3)? {
                "struct" => Kind::Struct,
                "interface" => Kind::Interface,
                "type" => Kind::Other,
                _ => {
                    if let Some(parent) = row.optional_text(4)? {
                        let parent = texts.name(parent);
                        let signature = Signature::Written { file, text: written.into() };
                        let all = types.methods.entry((package, parent)).or_default();
                        all.push((name, signature));
                    }
                    continue;
                }
            };
            let place = types.all.len();
            let id = row.get(1)?;
            types.by_id.insert(id, place);
            types.by_name.entry((package, name)).or_default().push(place);
            types.all.push(Type {
                id,
                file,
                package,
                name,
                kind,
                line: row.get(6)?,
                is_generic: has_parameters(written),
                alias_of: written.split_once(" = ").map(|(_, other)| other.into()),
                embedded: Vec::new(),
                fields: Vec::new(),
            });
        }
        types.add_embedded(db, index, texts)?;
        types.add_fields(db, index, texts)?;
        Ok(types)
    }

    fn add_embedded(
        &mut self,
        db: &Connection,
        index: &Index,
        texts: &mut Texts,
    ) -> rusqlite::Result<()> {
        let mut statement = db.prepare_cached(EMBEDDED)?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            let file = row.file(0, texts)?;
            let name = row.name(1, texts)?;
            let Some(package) = index.go.package_of(file) else { continue };
            for &place in self.by_name.get(&(package, name)).into_iter().flatten() {
                if self.all[place].file == file {
                    let embedded = match row.get(2)? {
                        Some(id) => Embedded::Own(id),
                        None => standard(row.text(3)?, row.optional_text(4)?, texts),
                    };
                    let written = row.text(3)?;
                    let field = texts.name(written.rsplit('.').next().unwrap_or(written));
                    self.all[place].fields.push(field);
                    self.all[place].embedded.push(embedded);
                }
            }
        }
        Ok(())
    }

    fn add_fields(
        &mut self,
        db: &Connection,
        index: &Index,
        texts: &mut Texts,
    ) -> rusqlite::Result<()> {
        let mut statement = db.prepare_cached(FIELDS)?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            let file = row.file(0, texts)?;
            let (name, field) = (row.name(1, texts)?, row.name(2, texts)?);
            let Some(package) = index.go.package_of(file) else { continue };
            for &place in self.by_name.get(&(package, name)).into_iter().flatten() {
                if self.all[place].file == file {
                    self.all[place].fields.push(field);
                }
            }
        }
        Ok(())
    }

    fn methods_of(&self, place: usize, depth: usize) -> Methods {
        let one = &self.all[place];
        let mut found = Methods::default();
        for (name, signature) in self.methods.get(&(one.package, one.name)).into_iter().flatten() {
            found.named.entry(*name).or_default().push(signature.clone());
        }
        let mut own: FxHashSet<Name> = found.named.keys().copied().collect();
        // An interface has no fields: what it embeds are its own methods.
        if one.kind != Kind::Interface {
            own.extend(&one.fields);
        }
        for embedded in &one.embedded {
            let inner = match embedded {
                Embedded::Own(id) => match self.by_id.get(id) {
                    Some(&inner) if depth < MAX_DEPTH => self.methods_of(inner, depth + 1),
                    _ => Methods { has_unknown: true, ..Methods::default() },
                },
                Embedded::Standard(methods) => Methods {
                    named: methods
                        .iter()
                        .map(|&(name, text)| (name, vec![Signature::Standard(text)]))
                        .collect(),
                    has_unknown: false,
                },
                Embedded::Unknown => Methods { has_unknown: true, ..Methods::default() },
            };
            found.has_unknown |= inner.has_unknown;
            #[expect(clippy::iter_over_hash_type, reason = "the result is a map")]
            for (name, signatures) in inner.named {
                if !own.contains(&name) {
                    found.named.entry(name).or_default().extend(signatures);
                }
            }
        }
        found
    }

    fn pairs_by_name(&self) -> Vec<Pair> {
        let mut interfaces = Vec::new();
        let mut others: Vec<(usize, Rc<Methods>)> = Vec::new();
        let mut with: FxHashMap<Name, Vec<usize>> = FxHashMap::default();
        for (place, one) in self.all.iter().enumerate() {
            if one.is_generic || one.alias_of.is_some() {
                continue;
            }
            let methods = self.methods_of(place, 0);
            if one.kind == Kind::Interface {
                if !methods.has_unknown && !methods.named.is_empty() {
                    interfaces.push((place, Rc::new(methods)));
                }
                continue;
            }
            #[expect(clippy::iter_over_hash_type, reason = "each name has its own list")]
            for name in methods.named.keys() {
                with.entry(*name).or_default().push(others.len());
            }
            others.push((place, Rc::new(methods)));
        }
        let mut pairs = Vec::new();
        for (interface, wanted) in interfaces {
            let having = |name| with.get(name).map_or(&[][..], Vec::as_slice);
            let rarest = wanted.named.keys().map(having).min_by_key(|types| types.len());
            for &place in rarest.into_iter().flatten() {
                let (one, given) = &others[place];
                if wanted.named.keys().all(|name| given.named.contains_key(name)) {
                    let (given, wanted) = (Rc::clone(given), Rc::clone(&wanted));
                    pairs.push(Pair { one: *one, interface, given, wanted });
                }
            }
        }
        pairs
    }
}

/// What a type embeds that isn't one of the project.
fn standard(written: &str, source: Option<&str>, texts: &mut Texts) -> Embedded {
    let (name, source) = (written.rsplit('.').next().unwrap_or(written), source.unwrap_or(""));
    let known = STANDARD.iter().find(|(from, one, _)| *from == source && *one == name);
    known.map_or(Embedded::Unknown, |(.., methods)| {
        Embedded::Standard(methods.iter().map(|&(name, text)| (texts.name(name), text)).collect())
    })
}

/// Two signatures are the same if the types in them mean the same, however each file
/// writes them.
struct Signatures<'a> {
    index: &'a Index,
    texts: &'a mut Texts,
    types: &'a Types,
    known: FxHashMap<(File, Rc<str>), Option<Rc<str>>>,
}

impl Signatures<'_> {
    fn fit(&mut self, wanted: &Methods, given: &Methods) -> bool {
        wanted.named.iter().all(|(&name, wanted)| {
            let is_public = self.texts.name_text(name).starts_with(char::is_uppercase);
            wanted.iter().any(|wanted| {
                given.named[&name].iter().any(|given| {
                    (is_public || self.are_of_one_package(wanted, given))
                        && self.meaning(wanted).is_some_and(|it| Some(it) == self.meaning(given))
                })
            })
        })
    }

    fn are_of_one_package(&self, one: &Signature, other: &Signature) -> bool {
        let package = |signature: &Signature| match signature {
            Signature::Written { file, .. } => self.index.go.package_of(*file),
            Signature::Standard(_) => None,
        };
        package(one).is_some_and(|one| Some(one) == package(other))
    }

    fn meaning(&mut self, signature: &Signature) -> Option<Rc<str>> {
        let (file, text) = match signature {
            Signature::Written { file, text } => (*file, text),
            Signature::Standard(text) => return Some((*text).into()),
        };
        if let Some(known) = self.known.get(&(file, Rc::clone(text))) {
            return known.clone();
        }
        let mut meaning = String::new();
        let types = &text[end_of_name(text)..];
        let found = self.add_function(file, types, 0, &mut meaning).map(|()| meaning.into());
        self.known.insert((file, Rc::clone(text)), found.clone());
        found
    }

    /// `(a, b int) error`
    fn add_function(
        &mut self,
        file: File,
        text: &str,
        depth: usize,
        to: &mut String,
    ) -> Option<()> {
        let (given, results) = text.split_at(end_of_brackets(text));
        let results = results.trim_ascii();
        for part in [given, results] {
            let is_list = part.starts_with('(') && end_of_brackets(part) == part.len();
            let types = if is_list { types_in(&part[1..part.len() - 1]) } else { vec![part] };
            to.push('(');
            for (at, typ) in types.into_iter().filter(|typ| !typ.is_empty()).enumerate() {
                if at > 0 {
                    to.push(',');
                }
                self.add_type(file, typ, depth, to)?;
            }
            to.push(')');
        }
        Some(())
    }

    fn add_type(&mut self, file: File, text: &str, depth: usize, to: &mut String) -> Option<()> {
        let text = text.trim_ascii();
        if depth > MAX_DEPTH {
            return None;
        }
        for sign in ["...", "*", "[]", "<-chan ", "chan<- ", "chan "] {
            if let Some(rest) = text.strip_prefix(sign) {
                to.push_str(sign);
                return self.add_type(file, rest, depth, to);
            }
        }
        if let Some(inner) = text.strip_prefix('(').and_then(|rest| rest.strip_suffix(')')) {
            return self.add_type(file, inner, depth, to);
        }
        if text.starts_with('[') {
            let (length, rest) = text.split_at(end_of_brackets(text));
            to.push_str(length);
            return self.add_type(file, rest, depth, to);
        }
        if let Some(rest) = text.strip_prefix("map[") {
            let end = end_of_brackets(&text["map".len()..]) - 1;
            to.push_str("map[");
            self.add_type(file, &rest[..end - 1], depth, to)?;
            to.push(']');
            return self.add_type(file, &rest[end..], depth, to);
        }
        if let Some(rest) = text.strip_prefix("func").filter(|rest| rest.starts_with('(')) {
            to.push_str("func");
            return self.add_function(file, rest, depth, to);
        }
        if text.ends_with('}') {
            let written: String = text.split_whitespace().collect();
            to.push_str(if written == "interface{}" { "any" } else { &written });
            return Some(());
        }
        let end = text.find('[').unwrap_or(text.len());
        self.add_name(file, &text[..end], depth, to)?;
        if let Some(made_with) = text[end..].strip_prefix('[') {
            to.push('[');
            for typ in types_in(made_with.strip_suffix(']')?) {
                self.add_type(file, typ, depth, to)?;
                to.push(',');
            }
            to.push(']');
        }
        Some(())
    }

    fn add_name(&mut self, file: File, text: &str, depth: usize, to: &mut String) -> Option<()> {
        let written = self.texts.name(text);
        let (package, name) = if text.contains('.') {
            let import = *self.index.go.imported(file, written)?.first()?;
            let Some(target) = import.target else {
                to.push_str(self.texts.name_text(import.source));
                to.push('.');
                to.push_str(self.texts.name_text(import.name));
                return Some(());
            };
            (self.index.go.package_of(target)?, import.name)
        } else {
            let behind = self.index.go.dot_imported(file, written).iter();
            let mut behind = behind.filter_map(|import| self.index.go.package_of(import.target?));
            let own = self.index.go.package_of(file)?;
            let is_own = self.types.by_name.contains_key(&(own, written));
            (if is_own { own } else { behind.next().unwrap_or(own) }, written)
        };
        let types = self.types;
        let Some(&place) = types.by_name.get(&(package, name)).and_then(|all| all.first()) else {
            to.push_str(match text {
                "byte" => "uint8",
                "rune" => "int32",
                text => text,
            });
            return Some(());
        };
        let found = &types.all[place];
        if let Some(other) = &found.alias_of {
            return self.add_type(found.file, other, depth + 1, to);
        }
        to.push_str(&package.to_string());
        to.push('#');
        to.push_str(self.texts.name_text(name));
        Some(())
    }
}
