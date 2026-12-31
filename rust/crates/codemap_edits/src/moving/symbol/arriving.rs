//! What the file of the new place gets: the code, and the imports that it needs.

use codemap_js::Allocator;
use codemap_js::oxc::ast::AstKind;
use codemap_js::oxc::semantic::SymbolId;
use codemap_js::oxc::span::Span;
use codemap_modules::paths::folder_of;
use codemap_modules::{Example, ImportKind, split_ending};
use codemap_text::{count, js};

use super::super::answer::LeftAlone;
use super::super::plan::refuse;
use super::code::{Code, JsxIn, Use};
use super::edits::{Edits, range};
use super::links::{
    Link, Name, Open, Style, Taken, Wanted, Way, extend, insert_behind, links_of, lists_of,
};
use super::names::{Names, is_example};
use super::pieces::{line_break, line_start, pieces_of, settings_of};
use super::plan::Plan;
use super::source::{Leaving, check_module};
use crate::Problem;
use crate::jsx::{self, Calls};
use crate::module_names::{By, names_in_code, names_in_comments};

/// A file that is there already.
pub(super) struct Target<'c, 's, 'a> {
    pub(super) code: &'c Code<'s, 'a>,
    pub(super) links: Vec<Link>,
    pub(super) lists: Vec<Link>,
}

/// The code on its way, with everything that it needs at the new place.
pub(super) struct Arriving {
    /// Changes in the moved code itself, at its old place.
    inner: Edits,
    pub(super) wanted: Vec<Wanted>,
    /// `export { a as b }`
    aliases: Vec<Wanted>,
    /// What stays in the old file, is needed at the new place, and isn't exported yet.
    pub(super) to_export: Vec<(SymbolId, Vec<usize>)>,
    pub(super) doubts: Vec<LeftAlone>,
}

/// The new text of a file that wasn't empty, and what was added to its imports.
pub(super) struct Arrived {
    pub(super) edits: Edits,
    pub(super) added: Vec<(usize, String)>,
}

impl<'c, 's, 'a> Target<'c, 's, 'a> {
    pub(super) fn of(arena: &Allocator, code: &'c Code<'s, 'a>) -> Self {
        Self { code, links: links_of(arena, code), lists: lists_of(code) }
    }
}

impl Arriving {
    pub(super) fn of(
        arena: &Allocator,
        names: &Names,
        plan: &Plan,
        leaving: &Leaving,
    ) -> Result<Self, Problem> {
        let mut arriving = Self {
            inner: Edits::default(),
            wanted: Vec::new(),
            aliases: Vec::new(),
            to_export: Vec::new(),
            doubts: Vec::new(),
        };
        arriving.bring_imports(names, plan, leaving)?;
        arriving.import_what_stays(names, plan, leaving)?;
        arriving.correct_names_inside(arena, names, plan, leaving)?;
        arriving.export(leaving);
        Ok(arriving)
    }

    fn doubt(&mut self, plan: &Plan, text: &str, reason: String) {
        let (file_path, text) = (plan.to.clone(), text.to_owned());
        self.doubts.push(LeftAlone { file_path, line_start: 1, text, reason });
    }

    fn bring_imports(
        &mut self,
        names: &Names,
        plan: &Plan,
        leaving: &Leaving,
    ) -> Result<(), Problem> {
        let jsx = JsxNeeds::of(names, leaving);
        for link in leaving.links.iter().filter(|link| link.way == Way::Import) {
            let is_needed = |symbol: Option<SymbolId>, own: &str| {
                leaving.uses().any(|it| it.symbol == symbol) || jsx.needs(jsx.in_moved_code, own)
            };
            let needed: Vec<_> =
                link.names.iter().filter(|name| is_needed(name.symbol, &name.own)).collect();
            if needed.is_empty() {
                continue;
            }
            if link.is_special {
                return refuse(format!(
                    "the moved code needs {}, which codemap can't write.",
                    link.module
                ));
            }
            let carried = match names.carry(link, &plan.from, &plan.to) {
                Ok(carried) => carried,
                Err(reason) => {
                    return refuse(format!(
                        "the moved code needs \"{}\", and {reason}.",
                        link.module
                    ));
                }
            };
            if let Some(reason) = carried.doubt {
                self.doubt(plan, &carried.module, reason);
            }
            if carried.target.as_ref() == Some(&plan.to) {
                // The names are at home there.
                let differs = |name: &&&Name| name.taken != Taken::Name(name.own.clone());
                if let Some(name) = needed.iter().find(differs) {
                    return refuse(format!(
                        "the moved code calls something of {} by another name, {}.",
                        plan.to, name.own
                    ));
                }
                continue;
            }
            let text = leaving.code.text();
            let names = needed.iter().map(|name| link.carried(name, &carried.module, text));
            self.wanted.extend(names);
        }
        Ok(())
    }

    fn import_what_stays(
        &mut self,
        names: &Names,
        plan: &Plan,
        leaving: &Leaving,
    ) -> Result<(), Problem> {
        let code = leaving.code;
        let jsx = JsxNeeds::of(names, leaving);
        let in_jsx = |name: &str| jsx.needs(jsx.in_moved_code, name);
        let for_jsx = jsx.names.iter().flatten().filter(|name| in_jsx(name));
        let mut known: Vec<SymbolId> = leaving
            .uses()
            .filter_map(|it| it.symbol)
            .chain(for_jsx.filter_map(|name| code.find(name)))
            .filter(|symbol| !code.is_import(*symbol) && !leaving.symbols.contains(symbol))
            .collect();
        known.sort_unstable();
        known.dedup();
        if known.is_empty() {
            return Ok(());
        }
        let module = name_between(names, plan, leaving, false)?;
        if let Some(reason) = names.doubt(&plan.to, &module, &plan.from) {
            self.doubt(plan, &module, reason);
        }
        for symbol in known {
            let own = code.name(symbol).to_owned();
            let exported = leaving.exported_as(symbol);
            let same = exported.iter().find(|taken| **taken == Taken::Name(own.clone()));
            let uses: Vec<&Use> = leaving.uses().filter(|it| it.symbol == Some(symbol)).collect();
            if exported.is_empty() || leaving.has_keyword(symbol) {
                let places = leaving.to_export(symbol, &uses);
                if !places.is_empty() {
                    self.to_export.push((symbol, places));
                }
            }
            let taken = same.or_else(|| exported.first()).cloned();
            let taken = taken.unwrap_or_else(|| Taken::Name(own.clone()));
            let is_type =
                code.is_only_a_type(symbol) || !in_jsx(&own) && uses.iter().all(|it| it.is_type);
            if !is_type && leaving.hides_value(symbol) {
                return refuse(format!(
                    "{} exports {own} only as a type, and the moved code needs its value.",
                    plan.from
                ));
            }
            self.wanted.push(Wanted {
                way: Way::Import,
                taken,
                own,
                is_type,
                is_marked: false,
                module: module.clone(),
                attributes: String::new(),
                note: String::new(),
            });
        }
        Ok(())
    }

    /// `import("./a")` and the like in the moved code.
    fn correct_names_inside(
        &mut self,
        arena: &Allocator,
        names: &Names,
        plan: &Plan,
        leaving: &Leaving,
    ) -> Result<(), Problem> {
        if folder_of(&plan.from) == folder_of(&plan.to) {
            return Ok(());
        }
        let code = leaving.code;
        let pieces = pieces_of(code, &leaving.moved);
        let all = [names_in_code(arena, code.source), names_in_comments(code.source)].concat();
        for it in all {
            let place = range(it.text);
            if !pieces.iter().any(|piece| piece.place.contains(&place.start)) {
                continue;
            }
            let By::Import(kind) = it.by else {
                let reason = "it is a way that starts at the file".to_owned();
                self.doubt(plan, it.name, reason);
                continue;
            };
            let carried = match names.carry_name(it.name, kind, &plan.from, &plan.to) {
                Ok(carried) => carried,
                Err(reason) => {
                    return refuse(format!("the moved code needs \"{}\", and {reason}.", it.name));
                }
            };
            if let Some(reason) = carried.doubt {
                self.doubt(plan, &carried.module, reason);
            }
            if carried.module == it.name {
                continue;
            }
            if it.is_sum {
                self.doubt(
                    plan,
                    it.name,
                    format!("it should be {}, but it isn't one text", carried.module),
                );
                continue;
            }
            self.inner.replace(place, carried.module);
        }
        Ok(())
    }

    fn export(&mut self, leaving: &Leaving) {
        let code = leaving.code;
        let is_needed = |symbol: &SymbolId| {
            !leaving.exported_as(*symbol).is_empty() || leaving.uses_left(*symbol).next().is_some()
        };
        let has_a_reader = leaving.symbols.iter().any(is_needed);
        for &symbol in &leaving.symbols {
            let own = code.name(symbol);
            let exported = leaving.exported_as(symbol);
            for taken in &exported {
                if let Taken::Name(name) = taken
                    && name != own
                {
                    self.aliases.push(Wanted {
                        way: Way::Export,
                        taken: Taken::Name(own.to_owned()),
                        own: name.clone(),
                        is_type: code.is_only_a_type(symbol),
                        is_marked: true,
                        module: String::new(),
                        attributes: String::new(),
                        note: String::new(),
                    });
                }
            }
            let has_own_name = exported.contains(&Taken::Name(own.to_owned()));
            let uses: Vec<&Use> = leaving.uses_left(symbol).collect();
            if has_own_name || !uses.is_empty() || !has_a_reader {
                add_keyword(code, &leaving.to_export(symbol, &uses), &mut self.inner);
            }
        }
    }

    /// The moved code as it stands at its new place.
    fn text(&self, leaving: &Leaving, style: Style) -> String {
        let code = leaving.code;
        let pieces = pieces_of(code, &leaving.moved);
        let mut texts: Vec<String> = pieces
            .iter()
            .map(|piece| self.inner.text_at(code.text(), piece.place.clone()))
            .collect();
        texts.extend((!self.aliases.is_empty()).then(|| style.own_exports(&self.aliases)));
        let text = texts.join("\n\n").replace("\r\n", "\n");
        if style.line_end == "\n" { text } else { text.replace('\n', style.line_end) }
    }

    pub(super) fn new_file(
        &self,
        names: &Names,
        plan: &Plan,
        leaving: &Leaving,
    ) -> Result<String, Problem> {
        let code = leaving.code;
        check_jsx(names, plan, leaving, None)?;
        let style = names.style(code, &leaving.links, None);
        let end = style.line_end;
        let settings = settings_of(code).join(end);
        let imports = style.statements(&self.wanted).join(end);
        let parts = [settings, imports, self.text(leaving, style)];
        let parts: Vec<_> = parts.into_iter().filter(|part| !part.is_empty()).collect();
        Ok(parts.join(&end.repeat(2)) + end)
    }

    /// For a file that is there: the changes to it.
    pub(super) fn join(
        &self,
        names: &Names,
        plan: &Plan,
        leaving: &Leaving,
        target: &Target,
    ) -> Result<Arrived, Problem> {
        let code = target.code;
        let text = code.text();
        let mut edits = Edits::default();
        let mut wanted = self.wanted.clone();
        if !code.statements.is_empty() {
            check_module(code)?;
        }
        check_settings(leaving, code, plan)?;
        check_jsx(names, plan, leaving, Some(code))?;
        let only_types = leave_out_known(names, plan, leaving, target, &mut wanted)?;
        let mut arriving = Vec::new();
        for link in &target.links {
            arriving.push(names_that_arrive(names, plan, leaving, target, link)?);
        }
        let symbols: Vec<SymbolId> = target
            .links
            .iter()
            .zip(&arriving)
            .flat_map(|(link, gone)| gone.iter().filter_map(|at| link.names[*at].symbol))
            .collect();
        check_free_names(leaving, target, &symbols, &wanted)?;
        let style = names.style(code, &target.links, Some((leaving.code, &leaving.links)));

        remove_own_exports(leaving, target, &mut edits);
        let without_note = |one: &Wanted| Wanted { note: String::new(), ..one.clone() };
        let named: Vec<Wanted> = wanted.iter().map(without_note).collect();
        let added = style.on_one_line().statements(&named);
        let mut links = Vec::new();
        for (link, mut gone) in target.links.iter().zip(arriving) {
            gone.extend(
                link.places(|name| name.symbol.is_some_and(|symbol| only_types.contains(&symbol))),
            );
            if !gone.is_empty() {
                link.remove(&gone, text, &mut edits);
            }
            links.push(Open { link, gone });
        }
        let left = extend(&links, wanted, text, &mut edits);
        let at = add_statements(code, &links, &style.statements(&left), style, &mut edits);

        let moved = self.text(leaving, style);
        let end = style.line_end;
        let reader = code.first_reader(&symbols);
        if let Some(statement) = reader {
            check_order(names, plan, leaving, target, statement)?;
            let place = pieces_of(code, &[statement])[0].place.start;
            edits.insert(place, format!("{moved}{end}{end}"));
        } else {
            let last = js::trim_end(text).len();
            let last = last + line_break(&text[last..]);
            // An import that goes can be the last line.
            let above = edits.text_at(text, 0..last);
            let before = match js::trim_end(&above).len() {
                0 => String::new(),
                stays => {
                    let lines = above[stays..].matches('\n').count();
                    end.repeat(2_usize.saturating_sub(lines))
                }
            };
            edits.insert(last, format!("{before}{moved}{end}"));
        }
        Ok(Arrived { edits, added: added.into_iter().map(|text| (at, text)).collect() })
    }
}

/// Takes out of `wanted` what the file has already, and refuses a name that is
/// something else there. Gives the names that it imports only as a type, although
/// the moved code needs their value.
fn leave_out_known(
    names: &Names,
    plan: &Plan,
    leaving: &Leaving,
    target: &Target,
    wanted: &mut Vec<Wanted>,
) -> Result<Vec<SymbolId>, Problem> {
    let code = target.code;
    let mut left = Vec::new();
    let mut only_types = Vec::new();
    for mut one in wanted.drain(..) {
        let kind = if one.is_type { ImportKind::Type } else { ImportKind::Import };
        let leads_to = names.led(&plan.to, &one.module, kind);
        let module = one.module.clone();
        let is_same_module = |link: &&Link| {
            link.module == module || leads_to.is_some() && names.led_by(&plan.to, link) == leads_to
        };
        // As the file spells it already.
        if let Some(link) = target.links.iter().find(is_same_module) {
            one.module.clone_from(&link.module);
        }
        let Some(symbol) = code.find(&one.own) else {
            left.push(one);
            continue;
        };
        let known = target.links.iter().filter(is_same_module).find_map(|link| {
            let name = link.names.iter().find(|name| name.symbol == Some(symbol))?;
            (name.taken == one.taken).then_some(link.is_type || name.is_type)
        });
        match known {
            Some(is_type) if !is_type || one.is_type => {}
            Some(_) => {
                only_types.push(symbol);
                left.push(one);
            }
            None => return Err(taken(plan, leaving, code, symbol)),
        }
    }
    *wanted = left;
    Ok(only_types)
}

/// `arriving` are the imports of the moved symbols, which go.
fn check_free_names(
    leaving: &Leaving,
    target: &Target,
    arriving: &[SymbolId],
    wanted: &[Wanted],
) -> Result<(), Problem> {
    let (old, new) = (leaving.code, target.code);
    for &symbol in &leaving.symbols {
        let name = old.name(symbol);
        if let Some(own) = new.find(name).filter(|own| !arriving.contains(own)) {
            let line = new.line(new.statements[new.statements_of(own)[0]].start);
            return refuse(format!("{}:{line} has a {name} of its own.", new.path));
        }
    }
    for it in leaving.uses().filter(|it| it.symbol.is_none()) {
        if new.find(it.name).is_some_and(|own| !is_react(it, &target.links, own)) {
            return refuse(format!(
                "{}:{} means the global {}, but {} has a {} of its own.",
                old.path,
                old.line(it.span.start),
                it.name,
                new.path,
                it.name
            ));
        }
    }
    let added = wanted.iter().filter(|it| it.module != "react").map(|it| &*it.own);
    let added: Vec<&str> = added.chain(leaving.symbols.iter().map(|it| old.name(*it))).collect();
    if let Some(it) = new.uses.iter().find(|it| it.symbol.is_none() && added.contains(&it.name)) {
        return refuse(format!(
            "{}:{} means the global {}, which the moved code would replace.",
            new.path,
            new.line(it.span.start),
            it.name
        ));
    }
    Ok(())
}

/// Types can say `React` without an import, and mean the package.
fn is_react(it: &Use, links: &[Link], own: SymbolId) -> bool {
    let mut links = links.iter().filter(|link| link.module == "react");
    it.is_type
        && it.name == "React"
        && links.any(|link| {
            let mut names = link.names.iter().filter(|name| !matches!(name.taken, Taken::Name(_)));
            names.any(|name| name.symbol == Some(own))
        })
}

fn taken(plan: &Plan, leaving: &Leaving, code: &Code, symbol: SymbolId) -> Problem {
    let line = code.line(code.statements[code.statements_of(symbol)[0]].start);
    let name = code.name(symbol);
    let own = leaving.code.path;
    let to = &plan.to;
    Problem::Refused(format!(
        "codemap move: the moved code uses {name} of {own}, but {to}:{line} has another {name}."
    ))
}

/// What the file imported from the old one, and has itself now. By their places in
/// the link.
fn names_that_arrive(
    names: &Names,
    plan: &Plan,
    leaving: &Leaving,
    target: &Target,
    link: &Link,
) -> Result<Vec<usize>, Problem> {
    let Some(module) = names.led_by(&plan.to, link).filter(|_| !link.is_star) else {
        return Ok(Vec::new());
    };
    let mut arrive = leaving.places_in(link);
    if module != plan.from {
        // Through a file that hands it on.
        arrive.retain(|at| match &link.names[*at].taken {
            Taken::Name(name) => names.ask.has(
                "SELECT 1 FROM re_export_chains
                 WHERE from_file = ?1 AND from_name = ?2 AND to_file = ?3 AND to_name = ?2",
                [&module, name, &plan.from],
            ),
            _ => false,
        });
    }
    let mut own = arrive.iter().map(|at| &link.names[*at]);
    if let Some(name) = own.find(|name| name.taken != Taken::Name(name.own.clone())) {
        let line = target.code.line(count(link.place.start));
        let Taken::Name(there) = &name.taken else { return Ok(Vec::new()) };
        return refuse(format!(
            "{}:{line} imports {there} as {}. Give it its own name there first.",
            plan.to, name.own
        ));
    }
    Ok(arrive)
}

/// `export { a }` for what has the word `export` itself now.
fn remove_own_exports(leaving: &Leaving, target: &Target, edits: &mut Edits) {
    let exported: Vec<Taken> =
        leaving.symbols.iter().flat_map(|symbol| leaving.exported_as(*symbol)).collect();
    for list in &target.lists {
        let gone = list.places(|name| {
            exported.contains(&name.taken) && name.taken == Taken::Name(name.own.clone())
        });
        if !gone.is_empty() {
            list.remove(&gone, target.code.text(), edits);
        }
    }
}

/// The moved code comes above the statement that reads it. So it can't read what
/// the file declares only below that.
fn check_order(
    names: &Names,
    plan: &Plan,
    leaving: &Leaving,
    target: &Target,
    reader: usize,
) -> Result<(), Problem> {
    let (old, new) = (leaving.code, target.code);
    let from_there = leaving.links.iter().filter(|link| {
        link.way == Way::Import && names.led_by(&plan.from, link).as_ref() == Some(&plan.to)
    });
    let imported: Vec<&Name> = from_there.flat_map(|link| &link.names).collect();
    let needed = old.needed_while_loading(|at| leaving.goes(at));
    let known: Vec<SymbolId> = needed
        .iter()
        .filter_map(|it| imported.iter().find(|name| name.symbol == it.symbol))
        .filter_map(|name| match &name.taken {
            Taken::Name(name) => new.find(name),
            _ => None,
        })
        .collect();
    let is_too_late = |symbol: &SymbolId| {
        !new.is_function(*symbol)
            && !new.is_import(*symbol)
            && new.statements_of(*symbol).iter().any(|at| *at >= reader)
    };
    let behind = new.needed_by(&known).into_iter().filter_map(|it| it.symbol);
    let late = known.iter().copied().chain(behind).find(is_too_late);
    late.map_or(Ok(()), |symbol| {
        refuse(format!(
            "{}:{} needs the moved code while the file loads, and that needs {}, which {} declares only later.",
            plan.to,
            new.line(new.statements[reader].start),
            new.name(symbol),
            plan.to
        ))
    })
}

/// JSX is a call of something that the file or its tsconfig names. `target` is the
/// file at the new place, if it is there.
fn check_jsx(
    names: &Names,
    plan: &Plan,
    leaving: &Leaving,
    target: Option<&Code>,
) -> Result<(), Problem> {
    let code = leaving.code;
    let Some(first) = leaving.moved.iter().find_map(|at| code.first_jsx(code.statements[*at]))
    else {
        return Ok(());
    };
    let (stem, ending) = split_ending(&plan.to);
    if matches!(ending, ".ts" | ".mts" | ".cts") {
        return refuse(format!(
            "{}:{} has JSX, which only a .tsx file can have. Move it to {stem}.tsx.",
            plan.from,
            code.line(first.start)
        ));
    }
    let (options, there) = (names.modules.jsx_for(&plan.from), names.modules.jsx_for(&plan.to));
    let own = Calls::of(&code.comments_at_top(), &options);
    // Comments about JSX go along to a new file.
    let comments = target.unwrap_or(code).comments_at_top();
    let new = Calls::of(&comments, &there);
    let is_known = target.is_some() || options.mode.is_some() && there.mode.is_some();
    if !is_known || own.is_like(&new) {
        return Ok(());
    }
    refuse(format!(
        "{} turns JSX into calls of {}, and {} into calls of {}.",
        plan.from,
        own.target(),
        plan.to,
        new.target()
    ))
}

/// New imports, behind those that are there. Gives their place.
pub(super) fn add_statements(
    code: &Code,
    links: &[Open],
    statements: &[String],
    style: Style,
    edits: &mut Edits,
) -> usize {
    let text = code.text();
    let mut imports = links.iter().rev().filter(|open| open.link.way == Way::Import);
    if let Some(open) = imports.clone().find(|open| open.is_left()) {
        if !statements.is_empty() {
            insert_behind(open.link, statements, text, edits);
        }
        return open.link.place.end;
    }
    if let Some(open) = imports.next() {
        // In the place of the last one.
        let start = line_start(text, open.link.start());
        if !statements.is_empty() {
            edits.insert(start, statements.join(style.line_end) + style.line_end);
        }
        return start;
    }
    let first = pieces_of(code, &(0..code.statements.len().min(1)).collect::<Vec<_>>());
    let behind = code.program().directives.last().map_or(0, |it| it.span.end as usize);
    let end = style.line_end;
    let all = statements.join(end);
    match first.first() {
        Some(piece) if !statements.is_empty() => {
            edits.insert(piece.place.start, format!("{all}{end}{end}"));
        }
        None if !statements.is_empty() => {
            let before = if behind == 0 { String::new() } else { end.repeat(2) };
            edits.insert(behind, format!("{before}{all}"));
        }
        _ => {}
    }
    first.first().map_or(behind, |piece| piece.place.start)
}

/// How one of the two files names the other: as it writes its own imports, or
/// like those of the old file.
pub(super) fn name_between(
    names: &Names,
    plan: &Plan,
    leaving: &Leaving,
    is_back: bool,
) -> Result<String, Problem> {
    let (old, new) = (&*plan.from, &*plan.to);
    let (file, target) = if is_back { (old, new) } else { (new, old) };
    let is_near = folder_of(file) == folder_of(target);
    let own_package = names.modules.package_folder(file);
    let mut examples = leaving
        .links
        .iter()
        .filter(|link| !is_back && plan.is_new && (!is_near || link.module.starts_with('.')))
        .filter_map(|link| Some((&*link.module, names.led_by(old, link)?)))
        .filter(|(name, led)| {
            is_example(name, led) && names.modules.package_folder(led) == own_package
        });
    let example = examples.next();
    let example = example.as_ref();
    let example = example.map(|(specifier, target)| Example { file: old, specifier, target });
    match names.name(example, file, target, ImportKind::Import) {
        Ok(name) => Ok(name),
        Err(reason) => refuse(format!("{reason}.")),
    }
}

/// `export ` in front of these declarations.
pub(super) fn add_keyword(code: &Code, statements: &[usize], edits: &mut Edits) {
    for at in statements {
        edits.insert_once(keyword_place(code, code.statements[*at]), "export ");
    }
}

/// Behind the decorators of a class.
fn keyword_place(code: &Code, statement: Span) -> usize {
    let is_class = |kind: &AstKind| matches!(kind, AstKind::Class(class) if class.span.start == statement.start || class.span.end == statement.end);
    let decorator = |kind: &AstKind| match kind {
        AstKind::Class(class) => class.decorators.last().map(|it| it.span.end as usize),
        _ => None,
    };
    let start = statement.start as usize;
    let end = code.find_kind(statement, is_class).and_then(|kind| decorator(&kind));
    let Some(end) = end else { return start };
    let rest = &code.text()[end..];
    end + rest.find(|c| !js::is_space(c)).unwrap_or(0)
}

/// `"use client"` says where all code of a file runs.
fn check_settings(leaving: &Leaving, target: &Code, plan: &Plan) -> Result<(), Problem> {
    let places = |code: &Code| -> Vec<String> {
        let directives = code.program().directives.iter().map(|it| it.directive.to_string());
        directives.filter(|it| it != "use strict").collect()
    };
    let (old, new) = (places(leaving.code), places(target));
    if old == new {
        return Ok(());
    }
    let text = |all: &[String]| {
        if all.is_empty() {
            "no such line".to_owned()
        } else {
            format!("\"{}\"", all.join("\", \""))
        }
    };
    refuse(format!(
        "{} starts with {}, and {} with {}.",
        plan.from,
        text(&old),
        plan.to,
        text(&new)
    ))
}

/// `React` for JSX, which names it nowhere.
pub(super) struct JsxNeeds {
    /// Nothing if the compiler brings the import.
    names: Option<[String; 2]>,
    pub(super) in_moved_code: JsxIn,
    pub(super) in_rest: JsxIn,
}

impl JsxNeeds {
    pub(super) fn of(names: &Names, leaving: &Leaving) -> Self {
        let code = leaving.code;
        let calls = Calls::of(&code.comments_at_top(), &names.modules.jsx_for(code.path));
        let within = |goes: bool| {
            let places = (0..code.statements.len()).filter(|at| leaving.goes(*at) == goes);
            places.map(|at| code.jsx_in(code.statements[at])).fold(JsxIn::default(), |all, it| {
                JsxIn {
                    has_any: all.has_any || it.has_any,
                    has_fragment: all.has_fragment || it.has_fragment,
                }
            })
        };
        Self {
            names: (calls.way != jsx::Way::Automatic)
                .then(|| calls.first_names().map(str::to_owned)),
            in_moved_code: within(true),
            in_rest: within(false),
        }
    }

    /// Whether this JSX is a call of `name`.
    pub(super) fn needs(&self, jsx: JsxIn, name: &str) -> bool {
        self.names.as_ref().is_some_and(|[factory, fragment]| {
            jsx.has_any && factory == name || jsx.has_fragment && fragment == name
        })
    }
}
