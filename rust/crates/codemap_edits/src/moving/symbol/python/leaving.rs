//! What moves, and what it needs from the file that it leaves.

use std::collections::{BTreeMap, BTreeSet};
use std::ops::Range;

use codemap_modules::paths::folder_of;
use codemap_python::{Imported, NameUse, StatementKind, When};
use codemap_text::{PYTHON_BUILTINS, js};

use super::super::super::plan::refuse;
use super::super::plan::Plan;
use super::Code;
use super::fixtures::Fixtures;
use crate::Problem;
use crate::ask::Ask;

/// Names that say something else in each file.
const OF_THE_FILE: [&str; 7] =
    ["__file__", "__name__", "__package__", "__path__", "__spec__", "__loader__", "__doc__"];

pub(super) struct Leaving<'a> {
    pub(super) code: &'a Code,
    pub(super) to: &'a str,
    pub(super) names: Vec<String>,
    /// Places in the list of statements, in order.
    pub(super) moved: Vec<usize>,
}

/// An import that the moved code needs.
#[derive(Clone, Debug)]
pub(super) struct Needed {
    /// `a` in `from a import b`, as the old file writes it.
    pub(super) module: Option<String>,
    pub(super) name: String,
    pub(super) local: Option<String>,
    /// Below `if TYPE_CHECKING:`
    pub(super) is_typing: bool,
    /// Only `if TYPE_CHECKING:` itself needs it.
    pub(super) is_for_head: bool,
    /// Its statement in the old file.
    pub(super) statement: usize,
    /// Where it stands there.
    pub(super) at: usize,
}

impl Needed {
    /// What the code calls it.
    pub(super) fn own(&self) -> &str {
        let own = self.local.as_ref().unwrap_or(&self.name);
        if self.local.is_some() || self.module.is_some() {
            own
        } else {
            own.split('.').next().unwrap_or(own)
        }
    }
}

#[derive(Default)]
pub(super) struct Needs {
    pub(super) imports: Vec<Needed>,
    /// Names that the old file declares and keeps.
    pub(super) helpers: BTreeSet<String>,
    /// Names of Python itself, with one place each.
    pub(super) builtins: BTreeMap<String, usize>,
    /// Places of `__name__` and the like, which say something else in another file.
    pub(super) of_the_file: Vec<usize>,
    /// `if TYPE_CHECKING:`, as the old file writes it.
    pub(super) type_head: Option<String>,
}

impl<'a> Leaving<'a> {
    pub(super) fn of(ask: &Ask, code: &'a Code, plan: &'a Plan) -> Result<Self, Problem> {
        let mut moved = BTreeSet::new();
        for name in &plan.symbols {
            let who = if name.starts_with("pytest_") {
                "pytest"
            } else if matches!(&**name, "__getattr__" | "__dir__" | "__all__") {
                "Python"
            } else {
                ""
            };
            if !who.is_empty() {
                return refuse(format!("{who} looks for {name} in {}.", code.path));
            }
            let mut is_there = false;
            for binder in code.binders(name).filter(|it| !code.is_listed(&it.place)) {
                is_there = true;
                moved.insert(statement_of(code, name, binder)?);
            }
            if !is_there {
                return refuse(format!("{} doesn't declare {name} at its top level.", code.path));
            }
            Fixtures { ask, plan, code }.check(name)?;
        }
        let is_moved = |name: &Range<usize>| plan.symbols.iter().any(|own| own == code.at(name));
        for at in &moved {
            let other = code.statement(*at).names.iter().find(|name| !is_moved(name));
            if let Some(other) = other {
                return refuse(format!(
                    "{} declares {} in the same statement.",
                    code.place(other.start),
                    code.at(other)
                ));
            }
        }
        // `save.retries = 3` belongs to `save`.
        for (at, statement) in code.layout.statements.iter().enumerate() {
            if statement.adds_to.as_ref().is_some_and(is_moved) {
                moved.insert(at);
            }
        }
        Ok(Self {
            code,
            to: &plan.to,
            names: plan.symbols.clone(),
            moved: moved.into_iter().collect(),
        })
    }

    pub(super) fn has(&self, name: &str) -> bool {
        self.names.iter().any(|own| own == name)
    }

    /// Whether a place in the old file moves.
    pub(super) fn goes(&self, at: usize) -> bool {
        self.code.statement_at(at).is_some_and(|it| self.moved.binary_search(&it).is_ok())
    }

    /// Whether what stays uses a name, apart from the statement that gives it.
    pub(super) fn is_left(&self, name: &str) -> bool {
        self.code.uses_of(name).any(|it| !it.is_bound && !self.goes(it.place.start))
    }

    fn uses(&self) -> impl Iterator<Item = &NameUse> {
        self.code.places.names.iter().filter(|it| self.goes(it.place.start))
    }

    pub(super) fn needs(&self) -> Result<Needs, Problem> {
        let code = self.code;
        if let Some(computed) = code.places.computed.iter().find(|it| self.goes(it.start)) {
            return refuse(format!(
                "{} puts together a name of the file, which has other names in another file.",
                code.place(computed.start)
            ));
        }
        let mut needs = Needs::default();
        let mut known = BTreeSet::new();
        for it in self.uses() {
            let name = code.at(&it.place);
            if self.has(name) || it.scope.is_some_and(|scope| scope != 0) {
                continue;
            }
            if it.scope.is_none() {
                if OF_THE_FILE.contains(&name) {
                    needs.of_the_file.push(it.place.start);
                }
                self.check_free_name(name, it)?;
                needs.builtins.entry(name.to_owned()).or_insert(it.place.start);
                continue;
            }
            if it.is_bound {
                return refuse(format!(
                    "{} gives {name} a new value, which another file can't do.",
                    code.place(it.place.start)
                ));
            }
            if !known.insert(name) {
                continue;
            }
            let imports: Vec<&Imported> = code.imports_of(name).collect();
            if imports.is_empty() {
                self.check_helper(name)?;
                needs.helpers.insert(name.to_owned());
                continue;
            }
            if code.binders(name).count() > imports.len() {
                return refuse(two_meanings(code, name, imports[0]));
            }
            needs.imports.extend(self.imports(name, &imports)?);
        }
        self.add_type_head(&mut needs, &known)?;
        needs.imports.sort_by_key(|it| it.at);
        Ok(needs)
    }

    fn add_type_head(&self, needs: &mut Needs, known: &BTreeSet<&str>) -> Result<(), Problem> {
        let code = self.code;
        let Some(first) = needs.imports.iter().find(|it| it.is_typing) else { return Ok(()) };
        let start = code.statement(first.statement).place.start;
        // With its comment, such as `# pragma: no cover`.
        let line = code.text[start..].split('\n').next().unwrap_or_default();
        let head = start..start + line.len();
        needs.type_head = Some(js::trim_end(line).to_owned());
        let names = code.places.names.iter().filter(|it| head.contains(&it.place.start));
        for name in names.map(|it| code.at(&it.place)).filter(|name| !known.contains(name)) {
            let imports: Vec<&Imported> = code.imports_of(name).collect();
            if !imports.is_empty() {
                let mut found = self.imports(name, &imports)?;
                for it in &mut found {
                    it.is_for_head = true;
                }
                needs.imports.extend(found);
            }
        }
        Ok(())
    }

    fn imports(&self, name: &str, imports: &[&Imported]) -> Result<Vec<Needed>, Problem> {
        let code = self.code;
        let is_part = |import: &Imported| import.module.is_none() && import.local.is_none();
        if imports.len() > 1 && !imports.iter().all(|import| is_part(import)) {
            return refuse(two_meanings(code, name, imports[1]));
        }
        // `import a.b` and `import a.c`: which of them does `a.b.save` need?
        let members: Vec<&str> = {
            let all = code.places.members.iter();
            let own = all.filter(|it| self.goes(it.place.start) && it.scope == Some(0));
            own.map(|it| &code.text[it.object.start..it.place.end]).collect()
        };
        let is_needed = |import: &&&Imported| {
            let module = code.at(&import.name);
            let is_in = |member: &&str| {
                member
                    .strip_prefix(module)
                    .is_some_and(|rest| rest.is_empty() || rest.starts_with('.'))
            };
            imports.len() == 1 || members.iter().any(is_in)
        };
        let mut found: Vec<&&Imported> = imports.iter().filter(is_needed).collect();
        if found.is_empty() {
            found = imports.iter().collect();
        }
        let to_needed = |import: &&Imported| {
            // Also in `if TYPE_CHECKING:` with other statements in it.
            let is_typing = import.when == When::Typing;
            let at = code
                .statement_at(import.name.start)
                .filter(|at| is_typing || code.statement(*at).kind == StatementKind::Import);
            let Some(statement) = at else {
                return refuse(two_meanings(code, name, import));
            };
            Ok(Needed {
                module: import.module.clone(),
                name: code.at(&import.name).to_owned(),
                local: import.local.as_ref().map(|local| code.at(local).to_owned()),
                is_typing,
                is_for_head: false,
                statement,
                at: import.name.start,
            })
        };
        found.into_iter().map(to_needed).collect()
    }

    fn check_free_name(&self, name: &str, it: &NameUse) -> Result<(), Problem> {
        let code = self.code;
        let place = code.place(it.place.start);
        // `__name__` may say what the new file is called, but a path has to lead somewhere.
        let is_elsewhere = folder_of(&code.path) != folder_of(self.to);
        if matches!(name, "__doc__" | "__path__" | "__loader__")
            || name == "__file__" && is_elsewhere
        {
            return refuse(format!(
                "{place} uses {name}, which says something else in another file."
            ));
        }
        if OF_THE_FILE.contains(&name) {
            return Ok(());
        }
        if matches!(name, "globals" | "locals" | "vars") && it.when == When::Loading {
            return refuse(format!(
                "{place} uses {name}(), which has other names in another file."
            ));
        }
        let star = code.places.imports.iter().find(|import| code.at(&import.name) == "*");
        match star {
            Some(star) if !PYTHON_BUILTINS.contains(&name) => refuse(format!(
                "{place} uses {name}, which can come from the `import *` at {}. Import it by its name first.",
                code.place(star.name.start)
            )),
            _ => Ok(()),
        }
    }

    /// An import gets the value once, when the old file is done.
    fn check_helper(&self, name: &str) -> Result<(), Problem> {
        let code = self.code;
        if let Some(it) = code.binders(name).find(|it| it.when == When::Called) {
            return refuse(format!(
                "the moved code uses {name}, and {} gives it a new value while the program runs. An import would keep the old one.",
                code.place(it.place.start)
            ));
        }
        let reads = code
            .uses_of(name)
            .filter(|it| it.when == When::Loading && !it.is_bound && self.goes(it.place.start));
        let Some(first) = reads.map(|it| it.place.start).min() else { return Ok(()) };
        let later = code.binders(name).find(|it| it.place.start > first);
        later.map_or(Ok(()), |it| {
            refuse(format!(
                "the moved code reads {name} while the file loads, and {} changes it after that. An import would bring what it is at the end.",
                code.place(it.place.start)
            ))
        })
    }
}

fn two_meanings(code: &Code, name: &str, import: &Imported) -> String {
    format!(
        "the moved code uses {name}, and {} is only one way to it, as in `try` with `except ImportError`.",
        code.place(import.name.start)
    )
}

/// The statement at the top level that declares the name here.
fn statement_of(code: &Code, name: &str, binder: &NameUse) -> Result<usize, Problem> {
    let place = code.place(binder.place.start);
    if binder.when == When::Called {
        return refuse(format!(
            "{place} gives {name} a new value while the program runs. Whoever imports it would keep the old one."
        ));
    }
    let Some(at) = code.statement_at(binder.place.start) else {
        return refuse(format!("{place} isn't in a statement."));
    };
    let statement = code.statement(at);
    if matches!(statement.kind, StatementKind::Import | StatementKind::TypeImports) {
        return refuse(format!(
            "{place} only imports {name}. Move it out of the file that declares it."
        ));
    }
    if !statement.names.contains(&binder.place) {
        return refuse(format!(
            "{place} declares {name} inside of another statement, such as `if` or `try`."
        ));
    }
    Ok(at)
}
