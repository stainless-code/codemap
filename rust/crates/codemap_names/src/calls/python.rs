//! Which function a call of Python runs, as far as the code says it.

use super::class_members::{Member, MemberName, Owner};
use super::receivers::{Meaning, Receivers};
use super::{Answer, Resolver, UNKNOWN, UNRESOLVED};
use crate::index::{Asking, Binding, Kind, Thing};
use crate::texts::{File, Name};

pub(super) struct PythonCall<'a> {
    pub(super) file: File,
    /// Nothing if the call begins with a variable of the function.
    pub(super) scope: Option<u32>,
    pub(super) callee: &'a str,
    /// The class of `self`, or the one that `super()` begins above.
    pub(super) own_class: Option<u32>,
}

impl<'a> Receivers<'a> {
    /// What a name means where it stands: `Store`, or `store.Store`.
    pub(super) fn python_meaning(
        &mut self,
        file: File,
        name: Name,
        scope: u32,
    ) -> Option<Meaning<'a>> {
        self.members.reads.add(file);
        // The name may come there later.
        if let Some(module) = self.index.python_module_of(file, name, scope) {
            self.members.reads.add(module);
        }
        let path = self.members.texts.name_text(name).to_owned();
        Meaning::of(self.python_path(file, &path, scope)?)
    }

    /// `a.b.C`: the longest beginning that an import names, and then name by name.
    fn python_path(&mut self, file: File, path: &str, scope: u32) -> Option<Thing<'a>> {
        let ends = path.match_indices('.').map(|(at, _)| at).chain([path.len()]);
        let mut found = None;
        for end in ends.collect::<Vec<_>>().into_iter().rev() {
            let name = self.members.texts.known_name(&path[..end]);
            found = name.and_then(|name| self.index.python_thing(file, name, scope));
            if found.is_some() {
                let rest = path[end..].split('.').filter(|part| !part.is_empty());
                for part in rest {
                    let Some(Thing::Module(module)) = found else {
                        return found.filter(is_outside);
                    };
                    self.members.reads.add(module);
                    // Its names are only known once it is loaded.
                    if !self.index.python.has(module) {
                        return None;
                    }
                    let name = self.members.texts.known_name(part);
                    found = name.and_then(|name| self.index.offered(module, name));
                }
                break;
            }
        }
        found
    }
}

impl<'a> Resolver<'a> {
    pub(super) fn python(&mut self, call: &PythonCall) -> rusqlite::Result<Answer> {
        let &PythonCall { file, scope, callee, own_class } = call;
        self.receivers.members.reads.start(file);
        let Some((object, last)) = callee.rsplit_once('.') else {
            return Ok(scope.map_or(UNKNOWN, |scope| self.python_function(file, callee, scope)));
        };
        let name = self.receivers.members.texts.name(last);
        if let Some(scope) = own_class {
            // `self.client.get()` depends on what the attribute holds.
            if object.contains('.') {
                return Ok(UNKNOWN);
            }
            let owner = Owner { file, scope };
            let member = if object == "super()" {
                self.receivers.members.find_above(owner, method(name))?
            } else {
                self.receivers.members.find(owner, method(name))?
            };
            return self.python_method(file, owner, member);
        }
        let Some(scope) = scope.filter(|_| !object.contains(['(', '*'])) else {
            return Ok(UNKNOWN);
        };
        match self.receivers.python_path(file, object, scope) {
            Some(Thing::Module(module)) => {
                let found = self.index.offered(module, name);
                Ok(self.python_answer(file, found.unwrap_or(Thing::Missing)))
            }
            Some(Thing::Symbol(symbol)) if symbol.kind == Kind::Class => {
                let owner = self.receivers.members.owner_of(symbol.file, symbol.id)?;
                let Some(owner) = owner else { return Ok(UNKNOWN) };
                let member = self.receivers.members.find(owner, method(name))?;
                self.python_method(file, owner, member)
            }
            Some(outside @ Thing::Outside(..)) => Ok(self.python_answer(file, outside)),
            Some(Thing::Missing) => Ok(UNRESOLVED),
            Some(Thing::Symbol(_)) | None => Ok(UNKNOWN),
        }
    }

    fn python_function(&mut self, file: File, callee: &str, scope: u32) -> Answer {
        if callee.ends_with("()") {
            return UNKNOWN;
        }
        let name = self.receivers.members.texts.name(callee);
        if let Some(thing) = self.index.python_thing(file, name, scope) {
            return self.python_answer(file, thing);
        }
        let binding = self.index.resolve_python(file, name, scope);
        Answer { kind: Some(binding.kind()), ..UNKNOWN }
    }

    /// What pytest calls for a parameter of a test or of another fixture. `asking`
    /// has the parameter.
    pub(super) fn fixture(
        &mut self,
        file: File,
        name: Name,
        class: Option<u32>,
        asking: Option<i64>,
    ) -> Answer {
        let members = &mut self.receivers.members;
        members.reads.start(file);
        let asking = Asking { file, class, symbol: asking };
        let look = &mut |file| members.reads.add(file);
        let Some(found) = self.index.fixture(members.texts, name, &asking, look) else {
            // Of pytest itself, or of an installed plugin.
            return Answer { kind: Some("library"), ..UNKNOWN };
        };
        Answer::found(file, found.id, found.file, None)
    }

    fn python_answer(&mut self, file: File, thing: Thing) -> Answer {
        match thing {
            Thing::Symbol(symbol) => {
                self.receivers.members.reads.add(symbol.file);
                let binding = if symbol.file == file {
                    Binding::SameFile(symbol)
                } else {
                    Binding::Imported(Some(symbol))
                };
                Answer { symbol: Some(symbol.id), kind: Some(binding.kind()), receiver: None }
            }
            Thing::Outside(importer, source) => {
                let texts = &*self.receivers.members.texts;
                let (importer, source) = (texts.path(importer), texts.name_text(source));
                let is_library = self.libraries.is_library(importer, source);
                Answer { kind: Some(if is_library { "library" } else { "unresolved" }), ..UNKNOWN }
            }
            // A module can't be called.
            Thing::Module(_) | Thing::Missing => UNRESOLVED,
        }
    }

    fn python_method(
        &mut self,
        file: File,
        owner: Owner,
        member: Option<Member>,
    ) -> rusqlite::Result<Answer> {
        let Some(member) = member.filter(|member| member.is_method) else { return Ok(UNKNOWN) };
        let receiver = self.receivers.members.symbol_of(owner)?;
        Ok(Answer::found(file, member.typed.id, member.typed.file, receiver))
    }
}

const fn is_outside(thing: &Thing) -> bool {
    matches!(thing, Thing::Outside(..))
}

const fn method(name: Name) -> MemberName {
    MemberName { name, is_private: false, is_static: false }
}
