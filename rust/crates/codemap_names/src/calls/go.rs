//! Which function a call of Go runs, as far as the code says it.
//!
//! For `client.Send()` that needs the type of `client`. The parser has written down the
//! way to it, `store.New()#0.client`, and here somebody walks it: from a name or a type
//! over fields, results and elements to the last type. A way that leads out of the
//! project ends there, and no method of the project is meant. One that nobody can follow
//! leaves the call open.

use std::rc::Rc;

use super::{Answer, Resolver, UNKNOWN, UNRESOLVED};
use crate::index::{Declared, Index, Kind, What};
use crate::texts::{File, Name, Texts};
use codemap_go::types::{element_of, end_of_type, field_of, key_of, named, results_of};

pub(super) struct GoCall<'a> {
    pub(super) file: File,
    pub(super) line: u32,
    /// Nothing if the call begins with a variable of the function.
    pub(super) scope: Option<u32>,
    pub(super) callee: &'a str,
    /// The way to the object. Nothing if nobody knows it, and for `store.New()`.
    pub(super) way: Option<&'a str>,
}

/// As far as embedded types are followed.
const MAX_DEPTH: usize = 8;
/// Its functions give back what they get, so perhaps a type of the project.
const GENERIC: [&str; 6] = ["slices", "maps", "iter", "sync", "sync/atomic", "context"];
/// Of Go itself.
const BUILT_IN: [&str; 18] = [
    "append", "cap", "clear", "close", "complex", "copy", "delete", "imag", "len", "make", "max",
    "min", "new", "panic", "print", "println", "real", "recover",
];

/// A type as it is written in a file.
#[derive(Clone, Debug)]
struct Typ {
    file: File,
    text: Rc<str>,
}

/// Where a way has led to so far.
#[derive(Clone, Debug)]
enum Held {
    Typ(Typ),
    Function(Declared),
    /// `(*Store, error)`
    Results(Typ),
    /// Something of another project.
    Outside,
    /// The same, of a type or a function that was made for another type: what comes out of
    /// an `atomic.Pointer[Store]` is a type of the project.
    OutsideWith,
}

/// What a type has under a name.
enum Member {
    Declared(Declared),
    /// The type itself stands in the other one without a name.
    Embedded(Typ),
    Outside,
    OutsideWith,
}

struct Walk<'a, 'b> {
    index: &'a Index,
    texts: &'b mut Texts,
    /// The files whose declarations have led here.
    read: Vec<File>,
    /// The variables whose value is being worked out.
    open: Vec<i64>,
}

impl Resolver<'_> {
    /// The method that `h.list` means in `handle("/", h.list)`, where nobody calls it.
    pub(super) fn go_method_as_value(
        &mut self,
        file: File,
        way: &str,
        name: &str,
    ) -> Option<(File, i64)> {
        self.receivers.members.reads.start(file);
        let texts = &mut *self.receivers.members.texts;
        let mut walk = Walk { index: self.index, texts, read: Vec::new(), open: Vec::new() };
        let found = walk.member_behind(file, way, name).ok();
        let read = walk.read;
        for other in read {
            self.receivers.members.reads.add(other);
        }
        let (member, _) = found.filter(|(member, _)| member.what == What::Method)?;
        self.receivers.members.reads.add(member.file);
        Some((member.file, member.id))
    }

    pub(super) fn go(&mut self, call: &GoCall) -> Answer {
        let &GoCall { file, line, scope, callee, way } = call;
        self.receivers.members.reads.start(file);
        let index = self.index;
        let mut walk = Walk {
            index,
            texts: &mut *self.receivers.members.texts,
            read: Vec::new(),
            open: Vec::new(),
        };
        let answer = match (way, callee.rsplit_once('.')) {
            (Some(way), Some((_, name))) => walk.method(file, way, name),
            (None, Some(_)) => {
                let written = walk.texts.name(callee);
                match index.go.imported(file, written) {
                    Some(imports) if imports.iter().all(|import| import.target.is_none()) => {
                        Found::Outside(imports.first().map(|import| import.source))
                    }
                    Some(imports) => {
                        let mut found =
                            imports.iter().flat_map(|&import| index.go.behind(file, import));
                        found.next().map_or(Found::Missing, called)
                    }
                    None => Found::Nothing,
                }
            }
            (_, None) => match scope {
                Some(scope) => walk.function((file, line), callee, scope),
                None => Found::Nothing,
            },
        };
        let read = walk.read;
        for other in read {
            self.receivers.members.reads.add(other);
        }
        match answer {
            Found::Symbol { id, file: declared, receiver } => {
                self.receivers.members.reads.add(declared);
                Answer::found(file, id, declared, receiver)
            }
            Found::Outside(source) => {
                let texts = &*self.receivers.members.texts;
                let is_library =
                    source.is_none_or(|source| self.libraries.has_module(file, source, texts));
                Answer { kind: Some(if is_library { "library" } else { "unresolved" }), ..UNKNOWN }
            }
            Found::OneOf(sources) => {
                let texts = &*self.receivers.members.texts;
                let mut sources = sources.into_iter();
                let is_library =
                    sources.any(|source| self.libraries.has_module(file, source, texts));
                if is_library { Answer { kind: Some("library"), ..UNKNOWN } } else { UNRESOLVED }
            }
            Found::BuiltIn => Answer { kind: Some("global"), ..UNKNOWN },
            Found::Missing => UNRESOLVED,
            Found::Nothing => UNKNOWN,
        }
    }
}

fn is_type(kind: Kind) -> bool {
    matches!(kind, Kind::Class | Kind::Interface | Kind::Type)
}

enum Found {
    Symbol {
        id: i64,
        file: File,
        receiver: Option<i64>,
    },
    /// With the package, if the call names it.
    Outside(Option<Name>),
    /// A name that one of these packages brings with `import . "x"`.
    OneOf(Vec<Name>),
    BuiltIn,
    /// The project should have it, and hasn't.
    Missing,
    /// Nobody knows.
    Nothing,
}

fn called(declared: &Declared) -> Found {
    match declared.what {
        What::Function | What::Method | What::Value | What::Field => {
            Found::Symbol { id: declared.id, file: declared.file, receiver: None }
        }
        // `Celsius(3)` makes a value of another type and runs nothing.
        What::Struct | What::Interface | What::Type => Found::Nothing,
    }
}

/// One of the results of a call.
fn result(results: &Typ, place: usize) -> Option<Typ> {
    let text = codemap_go::types::result(&results.text, place)?;
    Some(Typ { file: results.file, text: text.into() })
}

impl Walk<'_, '_> {
    fn function(&mut self, (file, line): (File, u32), name: &str, scope: u32) -> Found {
        let written = self.texts.name(name);
        // `run := func() { … }` in the function.
        let mut around = Some(scope);
        while let Some(here) = around.filter(|&here| here != 0) {
            let named = self.index.symbols.named_in(file, written, here);
            // Not the fields of its types. Two parts of the function can have one each.
            let mut own = named.iter().filter(|symbol| {
                symbol.scope == here && (symbol.kind == Kind::Function || is_type(symbol.kind))
            });
            if let Some(own) = own.rfind(|symbol| symbol.line <= line) {
                let is_type = is_type(own.kind);
                let own = Found::Symbol { id: own.id, file, receiver: None };
                return if is_type { Found::Nothing } else { own };
            }
            around = self.index.scopes.of(file).parent(here);
        }
        if let Some(&found) = self.index.go.meant(file, written).first() {
            return called(found);
        }
        let from = self.index.go.dot_imported(file, written);
        if !from.is_empty() {
            return Found::OneOf(from.iter().map(|import| import.source).collect());
        }
        if BUILT_IN.contains(&name) { Found::BuiltIn } else { Found::Missing }
    }

    fn method(&mut self, file: File, way: &str, name: &str) -> Found {
        match self.member_behind(file, way, name) {
            Ok((member, typ)) => {
                let receiver = self.type_symbol(&typ);
                Found::Symbol { id: member.id, file: member.file, receiver }
            }
            Err(found) => found,
        }
    }

    /// The field or method of a name at the end of a way, and the type that has it.
    fn member_behind(
        &mut self,
        file: File,
        way: &str,
        name: &str,
    ) -> Result<(Declared, Typ), Found> {
        let typ = match self.walk(file, way) {
            Some(Held::Typ(typ)) => typ,
            Some(Held::Results(results)) => result(&results, 0).ok_or(Found::Nothing)?,
            Some(Held::Outside | Held::OutsideWith) => return Err(Found::Outside(None)),
            Some(Held::Function(_)) | None => return Err(Found::Nothing),
        };
        let name = self.texts.name(name);
        match self.member(file, &typ, name, 0) {
            // A field of a type without a name has no symbol.
            Some(Member::Declared(member)) if member.id != 0 => Ok((member, typ)),
            Some(Member::Outside | Member::OutsideWith) => Err(Found::Outside(None)),
            _ => Err(Found::Nothing),
        }
    }

    fn walk(&mut self, file: File, way: &str) -> Option<Held> {
        let (mut held, mut rest) = self.start(file, way)?;
        while !rest.is_empty() {
            let end;
            (held, end) = if let Some(after) = rest.strip_prefix('.') {
                let length = after.find(['.', '(', '[', '{', '#']).unwrap_or(after.len());
                (self.taken(file, held, &after[..length])?, 1 + length)
            } else if rest.starts_with("()") {
                (self.result_of(held)?, 2)
            } else if let Some(after) = rest.strip_prefix('#') {
                let length = after.find(|c: char| !c.is_ascii_digit()).unwrap_or(after.len());
                let place = after[..length].parse().ok()?;
                let held = match held {
                    Held::Results(results) => Held::Typ(result(&results, place)?),
                    Held::Outside => Held::Outside,
                    _ => return None,
                };
                (held, 1 + length)
            } else if rest.starts_with("[]") {
                // `cast.To[Store](x)` of another project can give anything.
                if matches!(held, Held::Outside) && rest.starts_with("[]()") {
                    return None;
                }
                let held = match held {
                    // `Map[string]`: a function with its types.
                    Held::Function(_) => held,
                    held => self.part_of(held, element_of)?,
                };
                (held, 2)
            } else if rest.starts_with("{}") {
                (self.part_of(held, key_of)?, 2)
            } else {
                return None;
            };
            rest = &rest[end..];
        }
        Some(held)
    }

    /// What the way begins with, and the rest of it.
    fn start<'w>(&mut self, file: File, way: &'w str) -> Option<(Held, &'w str)> {
        if let Some(typ) = way.strip_prefix(':') {
            let is_package = |name: &str| {
                let name = self.texts.known_name(name);
                name.is_some_and(|name| self.index.go.imported_package(file, name).is_some())
            };
            let end = end_of_type(typ, &is_package);
            let text = typ[..end].into();
            return Some((Held::Typ(Typ { file, text }), &typ[end..]));
        }
        let ends = |text: &str| text.find(['.', '(', '[', '{', '#']).unwrap_or(text.len());
        let first = ends(way);
        let name = self.texts.name(&way[..first]);
        if way[first..].starts_with('.')
            && self.index.go.declared(file, name).is_empty()
            && let Some(is_own) = self.index.go.imported_package(file, name)
        {
            let end = first + 1 + ends(&way[first + 1..]);
            if !is_own {
                let written = self.texts.name(&way[..end]);
                let source = self.index.go.imported(file, written)?.first()?.source;
                let is_generic = GENERIC.contains(&self.texts.name_text(source));
                return (!is_generic).then_some((Held::Outside, &way[end..]));
            }
            let written = self.texts.name(&way[..end]);
            let imports = self.index.go.imported(file, written)?;
            let found =
                imports.iter().flat_map(|&one| self.index.go.behind(file, one)).next()?.clone();
            return self.begin(file, found, way, end);
        }
        let found = self.index.go.meant(file, name).first().copied().cloned();
        let Some(found) = found else {
            let is_outside = !self.index.go.dot_imported(file, name).is_empty();
            return is_outside.then_some((Held::Outside, &way[first..]));
        };
        self.begin(file, found, way, first)
    }

    /// `end` is where the name of `found` ends.
    fn begin<'w>(
        &mut self,
        file: File,
        found: Declared,
        way: &'w str,
        end: usize,
    ) -> Option<(Held, &'w str)> {
        let (name, rest) = way.split_at(end);
        if let What::Struct | What::Interface | What::Type = found.what {
            // `Celsius(3)` is a value of that type.
            let rest = rest.strip_prefix("()")?;
            self.read.push(found.file);
            return Some((Held::Typ(Typ { file, text: name.into() }), rest));
        }
        Some((self.held_by(found)?, rest))
    }

    fn held_by(&mut self, declared: Declared) -> Option<Held> {
        self.read.push(declared.file);
        match declared.what {
            What::Function | What::Method => Some(Held::Function(declared)),
            What::Value | What::Field => {
                let text = declared.typ?;
                match text.strip_prefix('=') {
                    // `var shared = New()`: the way starts in the file of the variable.
                    Some(way) => {
                        // `var a = b` and `var b = a`, in the middle of an edit.
                        if self.open.contains(&declared.id) {
                            return None;
                        }
                        self.open.push(declared.id);
                        let held = self.walk(declared.file, way);
                        self.open.pop();
                        held
                    }
                    None => Some(Held::Typ(Typ { file: declared.file, text })),
                }
            }
            // `Handler(run)` and `Handler.Serve`.
            What::Struct | What::Interface | What::Type => None,
        }
    }

    /// `.name`
    fn taken(&mut self, from: File, held: Held, name: &str) -> Option<Held> {
        let typ = match held {
            Held::Typ(typ) => typ,
            Held::Results(results) => result(&results, 0)?,
            Held::Outside | Held::OutsideWith => return Some(held),
            Held::Function(_) => return None,
        };
        let name = self.texts.name(name);
        match self.member(from, &typ, name, 0)? {
            Member::Declared(member) => self.held_by(member),
            Member::Embedded(typ) => Some(Held::Typ(typ)),
            Member::Outside => Some(Held::Outside),
            Member::OutsideWith => Some(Held::OutsideWith),
        }
    }

    /// `()`
    fn result_of(&mut self, held: Held) -> Option<Held> {
        match held {
            Held::Function(function) => {
                Some(Held::Results(Typ { file: function.file, text: function.typ? }))
            }
            Held::Typ(typ) => {
                let text = self.made_of(&typ)?;
                let results = results_of(&text.text)?.into();
                Some(Held::Results(Typ { file: text.file, text: results }))
            }
            Held::Outside => Some(Held::Outside),
            Held::Results(_) | Held::OutsideWith => None,
        }
    }

    /// `[]` and `{}`
    fn part_of(&mut self, held: Held, part: fn(&str) -> Option<&str>) -> Option<Held> {
        let typ = match held {
            Held::Typ(typ) => typ,
            Held::Results(results) => result(&results, 0)?,
            Held::Outside => return Some(Held::Outside),
            Held::Function(_) | Held::OutsideWith => return None,
        };
        let typ = self.made_of(&typ)?;
        let text = part(&typ.text)?.into();
        Some(Held::Typ(Typ { file: typ.file, text }))
    }

    /// `[]Handler` for a `Handlers`. A type without a name is itself.
    fn made_of(&mut self, typ: &Typ) -> Option<Typ> {
        let mut typ = typ.clone();
        for _ in 0..MAX_DEPTH {
            let Some(name) = named(&typ.text) else { return Some(typ) };
            let declared = self.declared(typ.file, name)?;
            if declared.what != What::Type {
                return None;
            }
            typ = Typ { file: declared.file, text: declared.typ? };
        }
        None
    }

    /// The declaration of `Store` or `store.Store`, as a file writes it.
    fn declared(&mut self, file: File, name: &str) -> Option<Declared> {
        let written = self.texts.name(name);
        let found = if name.contains('.') {
            let imports = self.index.go.imported(file, written)?;
            imports.iter().flat_map(|&one| self.index.go.behind(file, one)).next()?
        } else {
            *self.index.go.meant(file, written).first()?
        };
        self.read.push(found.file);
        Some(found.clone())
    }

    fn type_symbol(&mut self, typ: &Typ) -> Option<i64> {
        named(&typ.text).and_then(|name| self.declared(typ.file, name)).map(|typ| typ.id)
    }

    fn member(&mut self, from: File, typ: &Typ, name: Name, depth: usize) -> Option<Member> {
        if depth > MAX_DEPTH {
            return None;
        }
        let Some(written) = named(&typ.text) else {
            // `struct { in Event; want string }`
            let (text, is_embedded) = field_of(&typ.text, self.texts.name_text(name))?;
            let typ = Typ { file: typ.file, text: text.into() };
            let field = Declared {
                id: 0,
                file: typ.file,
                what: What::Field,
                typ: Some(Rc::clone(&typ.text)),
            };
            return Some(if is_embedded { Member::Embedded(typ) } else { Member::Declared(field) });
        };
        if written == "error" {
            return Some(Member::Outside);
        }
        if written.contains('.') {
            let written = self.texts.name(written);
            let imports = self.index.go.imported(typ.file, written)?;
            if imports.iter().all(|import| import.target.is_none()) {
                let is_made_with = typ.text.ends_with(']');
                return Some(if is_made_with { Member::OutsideWith } else { Member::Outside });
            }
        }
        let declared = self.declared(typ.file, written)?;
        let own = self.texts.name(written.rsplit('.').next().unwrap_or(written));
        let place = (declared.file, own);
        if let Some(&member) = self.index.go.members(from, place, name).first() {
            self.read.push(member.file);
            return Some(Member::Declared(member.clone()));
        }
        if declared.what == What::Type {
            // `type Old = New` has the methods of `New`, `type A B` the fields of `B`.
            let text = declared.typ?;
            return self.member(from, &Typ { file: declared.file, text }, name, depth + 1);
        }
        let mut outside = None;
        for (file, text) in self.index.go.embedded(place) {
            self.read.push(file);
            let inner = Typ { file, text };
            let last = named(&inner.text).and_then(|name| name.rsplit('.').next());
            if last.and_then(|last| self.texts.known_name(last)) == Some(name) {
                return Some(Member::Embedded(inner));
            }
            match self.member(from, &inner, name, depth + 1) {
                Some(other @ (Member::Outside | Member::OutsideWith)) => outside = Some(other),
                Some(found) => return Some(found),
                None => {}
            }
        }
        outside
    }
}
