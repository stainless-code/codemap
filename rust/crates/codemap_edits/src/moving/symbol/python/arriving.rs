//! The file at the new place.

use codemap_python::{ImportStatement, Imported, StatementKind, When};

use super::super::super::plan::refuse;
use super::super::edits::Edits;
use super::Code;
use super::leaving::{Leaving, Needed, Needs};
use super::text::{
    NewLines, add_block, add_imports, add_names, from_import, is_alone, line_end_of, pieces_of,
    remove_lines, remove_names, shown,
};
use super::ways::Ways;
use crate::Problem;

const BETWEEN: &str = "\n\n\n";

/// An import of the new file.
struct Import {
    /// Nothing for `import a.b`.
    module: Option<String>,
    /// `b as c`
    shown: String,
    needed: Needed,
}

pub(super) struct Arriving<'a> {
    pub(super) ways: &'a Ways<'a>,
    pub(super) leaving: &'a Leaving<'a>,
    pub(super) needs: &'a Needs,
    pub(super) to: &'a str,
}

/// What came to the imports of a file: where, and the new line.
pub(super) type Added = Vec<(usize, String)>;

impl Arriving<'_> {
    /// The moved code. In another folder, `from .a import b` in it has another name.
    fn code(&self) -> Result<Vec<(String, bool)>, Problem> {
        let old = self.leaving.code;
        let mut edits = Edits::default();
        for import in &old.layout.imports {
            let Some(module) = import.module.as_ref().filter(|it| self.leaving.goes(it.start))
            else {
                continue;
            };
            let name = old.at(module);
            let Some(new) = self.ways.carry(&old.path, name, self.to) else {
                return refuse(format!(
                    "{} imports from {name}, and no name leads there from {}.",
                    old.place(module.start),
                    self.to
                ));
            };
            if new != name {
                edits.replace(module.clone(), new);
            }
        }
        let pieces = pieces_of(old, &self.leaving.moved);
        let to_text = |piece: &super::text::Piece| {
            let text = edits.text_at(&old.text, piece.place.clone()).replace("\r\n", "\n");
            let mut statements = old.layout.statements[piece.statements.clone()].iter();
            (text, statements.any(|it| it.kind == StatementKind::Definition))
        };
        Ok(pieces.iter().map(to_text).collect())
    }

    fn text(&self) -> Result<(String, bool), Problem> {
        let mut all = String::new();
        let (mut was_definition, mut is_first) = (false, true);
        let mut starts_with_definition = false;
        for (text, is_definition) in self.code()? {
            if is_first {
                starts_with_definition = is_definition;
            } else {
                all.push_str(if was_definition || is_definition { BETWEEN } else { "\n" });
            }
            all.push_str(&text);
            (was_definition, is_first) = (is_definition, false);
        }
        Ok((all, starts_with_definition || was_definition))
    }

    /// Imports that the old file had, and one of the old file itself for what stays there.
    fn imports(&self) -> Result<Vec<Import>, Problem> {
        let old = self.leaving.code;
        let mut all = Vec::new();
        for needed in &self.needs.imports {
            let whole = needed.module.as_deref().unwrap_or(&needed.name);
            let Some(module) = self.ways.carry(&old.path, whole, self.to) else {
                return refuse(format!(
                    "{} imports from {whole}, and no name leads there from {}.",
                    old.place(old.statement(needed.statement).place.start),
                    self.to
                ));
            };
            all.push(Import {
                shown: shown(&needed.name, needed.local.as_deref()),
                module: needed.module.is_some().then_some(module),
                needed: needed.clone(),
            });
        }
        if !self.needs.helpers.is_empty() {
            let Some(module) = self.ways.to(self.to, &old.path, self.ways.is_relative(self.to))
            else {
                return refuse(format!("no name leads from {} to {}.", self.to, old.path));
            };
            for name in &self.needs.helpers {
                let needed = Needed {
                    module: Some(module.clone()),
                    name: name.clone(),
                    local: None,
                    is_typing: false,
                    is_for_head: false,
                    statement: usize::MAX,
                    at: usize::MAX,
                };
                all.push(Import { module: Some(module.clone()), shown: name.clone(), needed });
            }
        }
        Ok(all)
    }

    pub(super) fn new_file(&self) -> Result<String, Problem> {
        let old = self.leaving.code;
        let imports = self.imports()?;
        let (typing, plain): (Vec<&Import>, Vec<&Import>) =
            imports.iter().partition(|import| import.needed.is_typing);
        let mut parts = Vec::new();
        if old.has_future() {
            parts.push("from __future__ import annotations".to_owned());
        }
        let group = |import: &Import| {
            self.ways.group(self.to, import.module.as_ref().unwrap_or(&import.needed.name))
        };
        let lines = lines_of(&plain, |before, next| {
            // Groups stay apart, as in the old file.
            let statements = &old.layout.statements;
            let places = [before, next].map(|import| statements.get(import.needed.statement));
            let [Some(a), Some(b)] = places else { return group(before) != group(next) };
            old.text[a.place.end..b.place.start].contains("\n\n")
                || old.text[a.place.end..b.place.start].contains("\n\r\n")
        });
        if !lines.is_empty() {
            parts.push(lines.join("\n"));
        }
        if !typing.is_empty() {
            parts.push(self.type_block(&typing));
        }
        let (code, has_definition) = self.text()?;
        let head = parts.join("\n\n");
        let gap = if head.is_empty() {
            ""
        } else if has_definition {
            BETWEEN
        } else {
            "\n\n"
        };
        let text = format!("{head}{gap}{code}\n");
        Ok(if line_end_of(&old.text) == "\n" { text } else { text.replace('\n', "\r\n") })
    }

    pub(super) fn join(&self, target: &Code) -> Result<(Edits, Added), Problem> {
        let old = self.leaving.code;
        let mut edits = Edits::default();
        let line_end = line_end_of(&target.text);
        if target.layout.statements.is_empty() {
            // An empty `__init__.py`, or one with nothing but comments.
            let end = codemap_text::js::trim_end(&target.text).len();
            let gap = if end == 0 { String::new() } else { line_end.repeat(2) };
            edits.replace(end..target.text.len(), format!("{gap}{}", self.new_file()?));
            return Ok((edits, Added::new()));
        }
        self.add_future(target, &mut edits)?;
        let gone = self.remove_own_imports(target, &mut edits)?;
        self.check_free_names(target)?;
        let mut wanted = Vec::new();
        for import in self.imports()? {
            if !self.is_known(target, &import)? {
                remove_type_import(target, &import, &mut edits);
                wanted.push(import);
            }
        }
        let mut added = Added::new();
        let (typing, plain): (Vec<Import>, Vec<Import>) =
            wanted.into_iter().partition(|import| import.needed.is_typing);
        let typing =
            extend(target, typing, StatementKind::TypeImports, &gone, &mut edits, &mut added);
        // Without a new block, nobody needs `TYPE_CHECKING`.
        let plain =
            plain.into_iter().filter(|it| !typing.is_empty() || !it.needed.is_for_head).collect();
        let mut left = extend(target, plain, StatementKind::Import, &gone, &mut edits, &mut added);
        left.sort_by_key(|it| it.needed.at);
        let to_line = |import: &Vec<&Import>| {
            let module = import[0].module.as_ref().unwrap_or(&import[0].needed.name);
            let line = lines_of(import, |_, _| false).join("\n").replace('\n', line_end);
            (self.ways.group(self.to, module), line)
        };
        let mut by_module: Vec<Vec<&Import>> = Vec::new();
        for import in &left {
            let is_same =
                |all: &&mut Vec<&Import>| import.module.is_some() && all[0].module == import.module;
            match by_module.iter_mut().find(is_same) {
                Some(all) => all.push(import),
                None => by_module.push(vec![import]),
            }
        }
        let lines: NewLines = by_module.iter().map(to_line).collect();
        if !lines.is_empty() {
            let group_of = |import: &ImportStatement| self.ways.group_of(target, import);
            added.extend(add_imports(target, &lines, group_of, &gone, &mut edits));
        }
        if !typing.is_empty() {
            let typing: Vec<&Import> = typing.iter().collect();
            let at = if let Some((at, indent)) = end_of_type_block(target) {
                let next = format!("{line_end}{indent}");
                let lines = lines_of(&typing, |_, _| false).join("\n").replace('\n', &next);
                edits.insert(at, format!("{next}{lines}"));
                at
            } else {
                let block = self.type_block(&typing);
                add_block(target, &block.replace('\n', line_end), &mut edits)
            };
            added.extend(typing.iter().map(|it| (at, it.line())));
        }

        let (code, has_definition) = self.text()?;
        let place = self.place(target)?;
        let next =
            target.layout.statements.get(place).map(|_| super::text::with_comments(target, place));
        let code = code.replace('\n', line_end);
        let wide = line_end.repeat(3);
        if let Some(next) = next {
            edits.insert(next.start, format!("{code}{wide}"));
        } else {
            let text = &*target.text;
            let end = codemap_text::js::trim_end(text).len();
            let last = target.layout.statements.last();
            let is_wide = has_definition
                || last.is_none_or(|it| {
                    matches!(
                        it.kind,
                        StatementKind::Definition | StatementKind::Import | StatementKind::Other
                    )
                });
            let gap = if end == 0 {
                String::new()
            } else if is_wide {
                wide
            } else {
                line_end.repeat(
                    1 + usize::from(
                        old.statement(self.leaving.moved[0]).kind != StatementKind::Assignment,
                    ),
                )
            };
            edits.replace(end..text.len(), format!("{gap}{code}{line_end}"));
        }
        Ok((edits, added))
    }

    /// Where the code goes in: above the first statement that uses it, above
    /// `if __name__ == "__main__":`, or at the end.
    fn place(&self, target: &Code) -> Result<usize, Problem> {
        let statements = &target.layout.statements;
        let reader = |name: &String| {
            let uses =
                target.uses_of(name).filter(|it| !it.is_bound && !target.is_listed(&it.place));
            uses.filter_map(|it| target.statement_at(it.place.start)).min()
        };
        let reader = self.leaving.names.iter().filter_map(reader).min();
        let Some(reader) = reader else {
            let main = statements.iter().rposition(|it| it.kind != StatementKind::Main);
            return Ok(main.map_or(0, |last| last + 1));
        };
        // What the code itself needs of this file has to stand above it.
        let old = self.leaving.code;
        let reads = old.places.names.iter().filter(|it| {
            it.when == When::Loading && !it.is_bound && self.leaving.goes(it.place.start)
        });
        for it in reads {
            let name = old.at(&it.place);
            let own =
                target.binders(name).filter_map(|it| target.statement_at(it.place.start)).max();
            if let Some(own) = own.filter(|own| *own >= reader && !self.leaving.has(name)) {
                return refuse(format!(
                    "{} uses the moved code, which needs {name}, and that comes only at {}.",
                    target.place(target.statement(reader).place.start),
                    target.place(target.statement(own).place.start)
                ));
            }
        }
        Ok(reader)
    }

    fn type_block(&self, imports: &[&Import]) -> String {
        let head = self.needs.type_head.as_deref().unwrap_or("if TYPE_CHECKING:");
        let lines = lines_of(imports, |_, _| false).join("\n").replace('\n', "\n    ");
        format!("{head}\n    {lines}")
    }

    /// `from __future__ import annotations` comes along if it changes nothing for the
    /// code that is there.
    fn add_future(&self, target: &Code, edits: &mut Edits) -> Result<(), Problem> {
        let old = self.leaving.code;
        let is_type = |it: &codemap_python::NameUse| {
            it.when == When::Typing && self.leaving.goes(it.place.start)
        };
        if !old.has_future() || target.has_future() || !old.places.names.iter().any(is_type) {
            return Ok(());
        }
        if target.layout.has_annotations {
            return refuse(format!(
                "{} has `from __future__ import annotations`, and {} hasn't, so Python would read the types at once. Add it there first.",
                old.path, target.path
            ));
        }
        let line_end = line_end_of(&target.text);
        let first = target.statement(0);
        let line = "from __future__ import annotations";
        if first.kind == StatementKind::Docstring {
            let end = super::text::with_comments(target, 0).end;
            edits.insert(end, format!("{line_end}{line_end}{line}"));
        } else {
            let is_wide = first.kind == StatementKind::Definition;
            let gap = line_end.repeat(if is_wide { 3 } else { 2 });
            edits.insert(super::text::with_comments(target, 0).start, format!("{line}{gap}"));
        }
        Ok(())
    }

    /// `from old import save` in the new file goes. Gives the statements that go.
    fn remove_own_imports(&self, target: &Code, edits: &mut Edits) -> Result<Vec<usize>, Problem> {
        let mut gone = Vec::new();
        for import in &target.layout.imports {
            let Some(module) = &import.module else { continue };
            if !self.ways.leads(&target.path, target.at(module), &self.leaving.code.path) {
                continue;
            }
            let names: Vec<usize> = (0..import.names.len())
                .filter(|at| self.leaving.has(target.at(&import.names[*at].name)))
                .collect();
            let Some(first) = names.first() else { continue };
            let statement = target.statement_at(import.place.start);
            let at_top = statement.filter(|at| target.statement(*at).kind == StatementKind::Import);
            let Some(statement) = at_top.filter(|_| is_alone(&target.text, &import.place)) else {
                return refuse(format!(
                    "{} imports {} in the middle of the code. Import it at the top first.",
                    target.place(import.place.start),
                    target.at(&import.names[*first].name)
                ));
            };
            let other = names.iter().find_map(|at| {
                let name = &import.names[*at];
                let local = target.at(name.local.as_ref()?);
                (local != target.at(&name.name)).then(|| (target.at(&name.name), local))
            });
            if let Some((name, local)) = other {
                return refuse(format!(
                    "{} imports {name} as {local}. Give it its own name there first.",
                    target.place(import.place.start)
                ));
            }
            if names.len() == import.names.len() {
                gone.push(statement);
                remove_lines(&target.text, &import.place, edits);
            } else {
                remove_names(import, &names, edits);
            }
        }
        Ok(gone)
    }

    fn check_free_names(&self, target: &Code) -> Result<(), Problem> {
        let old = self.leaving.code;
        for name in &self.leaving.names {
            for binder in target.binders(name) {
                let import = target.imports_of(name).find(|it| {
                    let module = it.module.as_deref();
                    module.is_some_and(|module| self.ways.leads(&target.path, module, &old.path))
                });
                if import.is_none() {
                    return refuse(format!(
                        "{} has a {name} of its own.",
                        target.place(binder.place.start)
                    ));
                }
            }
            let free = target
                .places
                .names
                .iter()
                .find(|it| it.scope.is_none() && target.at(&it.place) == name);
            if let Some(free) = free {
                return refuse(format!(
                    "{} means another {name}, which the moved code would replace.",
                    target.place(free.place.start)
                ));
            }
        }
        for (name, at) in &self.needs.builtins {
            if target.binders(name).next().is_some() {
                return refuse(format!(
                    "{} means the {name} of Python, but {} has a {name} of its own.",
                    old.place(*at),
                    target.path
                ));
            }
        }
        Ok(())
    }

    /// Whether the moved code needs the name while the program runs, not only in types.
    fn runs_with(&self, name: &str) -> bool {
        let old = self.leaving.code;
        let runs = |at: usize, when: When| when != When::Typing && self.leaving.goes(at);
        let is_root = |object: &str| object.split('.').next() == Some(name);
        old.uses_of(name).any(|it| runs(it.place.start, it.when))
            || old.places.members.iter().any(|it| {
                it.scope == Some(0) && runs(it.place.start, it.when) && is_root(old.at(&it.object))
            })
    }

    /// Whether the new file has the import already, or declares the name itself.
    fn is_known(&self, target: &Code, import: &Import) -> Result<bool, Problem> {
        let own = import.needed.own();
        let Some(binder) = target.binders(own).next() else { return Ok(false) };
        let old = self.leaving.code;
        let is_helper = import.needed.statement == usize::MAX;
        let is_of_target =
            import.needed.module.as_ref().is_some_and(|module| {
                !is_helper && self.ways.leads(&old.path, module, &target.path)
            });
        if is_of_target && import.needed.name == own {
            return Ok(true);
        }
        let is_same = |it: &&Imported| {
            let name = target.at(&it.name);
            let local = it.local.as_ref().map(|local| target.at(local));
            if name != import.needed.name
                || local.unwrap_or(name)
                    != import.needed.local.as_deref().unwrap_or(&import.needed.name)
            {
                return false;
            }
            match (&it.module, &import.module) {
                (None, None) => true,
                (Some(own), Some(new)) => {
                    own == new || {
                        let (a, b) = (
                            self.ways.find(&target.path, own),
                            if is_helper {
                                codemap_modules::Target::File(old.path.clone())
                            } else {
                                self.ways
                                    .find(&old.path, import.needed.module.as_deref().unwrap_or(new))
                            },
                        );
                        a == b && matches!(a, codemap_modules::Target::File(_))
                    }
                }
                _ => false,
            }
        };
        let mut same = target.imports_of(own).filter(is_same).peekable();
        if same.peek().is_some() {
            // Below `if TYPE_CHECKING:`, the name isn't there while the program runs.
            let is_for_types = |it| type_import_of(target, it).is_some();
            return Ok(!self.runs_with(own) || !same.all(is_for_types));
        }
        // `import a.b` and `import a.c` go well together.
        let is_part = import.module.is_none() && import.needed.local.is_none();
        if is_part && target.imports_of(own).all(|it| it.module.is_none() && it.local.is_none()) {
            return Ok(false);
        }
        refuse(format!(
            "the moved code uses {own} of {}, but {} has another {own}.",
            old.path,
            target.place(binder.place.start)
        ))
    }
}

/// The statement below `if TYPE_CHECKING:` that has this import.
fn type_import_of<'c>(code: &'c Code, import: &Imported) -> Option<&'c ImportStatement> {
    let block = code.statement(code.statement_at(import.name.start)?);
    let is_it = |it: &&ImportStatement| it.place.contains(&import.name.start);
    code.layout.imports.iter().find(is_it).filter(|_| block.kind == StatementKind::TypeImports)
}

/// Takes away what a real import replaces. The last import of a block stays, because
/// Python has no empty blocks.
fn remove_type_import(target: &Code, import: &Import, edits: &mut Edits) {
    for own in target.imports_of(import.needed.own()) {
        let Some(statement) = type_import_of(target, own) else { continue };
        let Some(at) = statement.names.iter().position(|it| it.name == own.name) else { continue };
        let block = target.statement_at(statement.place.start);
        let is_alone_in_block =
            target.layout.imports.iter().all(|it| {
                it.place == statement.place || target.statement_at(it.place.start) != block
            });
        if statement.names.len() > 1 {
            remove_names(statement, &[at], edits);
        } else if !is_alone_in_block && is_alone(&target.text, &statement.place) {
            remove_lines(&target.text, &statement.place, edits);
        }
    }
}

/// Where another line fits into `if TYPE_CHECKING:`, with the spaces in front of it.
fn end_of_type_block(target: &Code) -> Option<(usize, &str)> {
    let is_block = |at: usize| target.statement(at).kind == StatementKind::TypeImports;
    let block = (0..target.layout.statements.len()).rfind(|at| is_block(*at))?;
    let is_in = |it: &&ImportStatement| target.statement_at(it.place.start) == Some(block);
    let last = target.layout.imports.iter().rfind(is_in)?;
    let line = target.text[..last.place.start].rfind('\n').map_or(0, |end| end + 1);
    let indent = &target.text[line..last.place.start];
    let is_blank = !indent.is_empty() && indent.trim_matches([' ', '\t']).is_empty();
    is_blank.then(|| (super::text::with_comments(target, block).end, indent))
}

/// Brings names into imports that are there. Gives the others.
fn extend(
    target: &Code,
    wanted: Vec<Import>,
    kind: StatementKind,
    gone: &[usize],
    edits: &mut Edits,
    added: &mut Added,
) -> Vec<Import> {
    let mut left = Vec::new();
    let mut by_statement: Vec<(&ImportStatement, Vec<String>)> = Vec::new();
    for import in wanted {
        let fits = |it: &&ImportStatement| {
            let statement = target.statement_at(it.place.start);
            let is_there = statement
                .is_some_and(|at| target.statement(at).kind == kind && !gone.contains(&at));
            let module = it.module.as_ref().map(|module| target.at(module));
            is_there
                && module.is_some()
                && module == import.module.as_deref()
                && target.at(&it.names[0].name) != "*"
        };
        let Some(there) = target.layout.imports.iter().find(fits) else {
            left.push(import);
            continue;
        };
        added.push((there.place.start, import.line()));
        match by_statement.iter_mut().find(|(one, _)| one.place == there.place) {
            Some((_, names)) => names.push(import.shown),
            None => by_statement.push((there, vec![import.shown])),
        }
    }
    for (statement, names) in by_statement {
        add_names(target, statement, &names, edits);
    }
    left
}

impl Import {
    fn line(&self) -> String {
        match &self.module {
            Some(module) => format!("from {module} import {}", self.shown),
            None => format!("import {}", self.shown),
        }
    }
}

/// One line for each module. `is_apart` says whether an empty line comes between two
/// statements of the old file.
fn lines_of(imports: &[&Import], is_apart: impl Fn(&Import, &Import) -> bool) -> Vec<String> {
    let mut groups: Vec<(&Import, Vec<String>)> = Vec::new();
    for import in imports {
        let is_same = |own: &Import| own.module.is_some() && own.module == import.module;
        if let Some((_, names)) = groups.iter_mut().find(|(own, _)| is_same(own)) {
            names.push(import.shown.clone());
        } else {
            groups.push((import, vec![import.shown.clone()]));
        }
    }
    let mut lines = Vec::new();
    let mut before: Option<&Import> = None;
    for (import, names) in groups {
        if before.is_some_and(|before| is_apart(before, import)) {
            lines.push(String::new());
        }
        before = Some(import);
        lines.push(match &import.module {
            Some(module) => from_import(module, &names, "\n"),
            None => format!("import {}", names.join(", ")),
        });
    }
    lines
}
