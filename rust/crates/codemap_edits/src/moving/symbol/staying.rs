//! What the old file looks like without the code that left it.

use codemap_js::oxc::ast::AstKind;
use codemap_js::oxc::semantic::SymbolId;

use super::super::answer::LeftAlone;
use super::super::plan::refuse;
use super::Changed;
use super::arriving::{Arriving, JsxNeeds, add_keyword, add_statements, name_between};
use super::edits::{Edits, range};
use super::links::{Link, Open, Style, Taken, Wanted, Way, extend};
use super::names::Names;
use super::pieces::pieces_of;
use super::plan::Plan;
use super::source::Leaving;
use crate::Problem;

pub(super) fn stay<'a>(
    names: &Names,
    plan: &Plan,
    leaving: &Leaving<'_, '_, 'a>,
    arriving: &Arriving,
    keeps_export: bool,
) -> Result<(Changed<'a>, Option<LeftAlone>), Problem> {
    let code = leaving.code;
    let text = code.text();
    let mut edits = Edits::default();
    let mut changes = Vec::new();
    for piece in pieces_of(code, &leaving.moved) {
        edits.remove(piece.gone(text));
    }
    for list in &leaving.lists {
        let is_moved =
            |name: &str| code.find(name).is_some_and(|own| leaving.symbols.contains(&own));
        let gone = list.places(|name| matches!(&name.taken, Taken::Name(own) if is_moved(own)));
        if !gone.is_empty() {
            list.remove(&gone, text, &mut edits);
        }
    }
    let jsx = JsxNeeds::of(names, plan, leaving);
    let has_jsx_left =
        (0..code.statements.len()).any(|at| !leaving.goes(at) && code.has_jsx(code.statements[at]));
    let is_idle = |symbol: SymbolId, own: &str| {
        let is_in_jsx = jsx.has(own);
        let was_needed = leaving.uses().any(|it| it.symbol == Some(symbol))
            || is_in_jsx && jsx.is_in_moved_code();
        let mut uses = code.uses.iter().filter(|it| it.symbol == Some(symbol));
        was_needed && !uses.any(|it| !leaving.goes(it.statement)) && !(is_in_jsx && has_jsx_left)
    };
    let mut open: Vec<Open> = Vec::new();
    for link in &leaving.links {
        if link.way == Way::Import && names.led_by(&plan.from, link).as_ref() == Some(&plan.from) {
            return refuse(format!("{} imports itself.", plan.from));
        }
        let gone = link.places(|name| name.symbol.is_some_and(|symbol| is_idle(symbol, &name.own)));
        if !gone.is_empty() {
            let names: Vec<Wanted> =
                gone.iter().map(|at| link.wanted(&link.names[*at], &link.module)).collect();
            let style = Style::of(code, &leaving.links).unwrap_or_else(|| Style::of_text(text));
            let before = style.statements(&names).join(" ");
            changes.push((link.place.start, before, String::new()));
            link.remove(&gone, text, &mut edits);
        }
        open.push(Open { link, gone });
    }
    let wanted = wanted_back(names, plan, leaving, keeps_export)?;
    let doubt = wanted.first().and_then(|one| {
        let reason = names.doubt(&plan.from, &one.module, &plan.to)?;
        let (file_path, text) = (plan.from.clone(), one.module.clone());
        Some(LeftAlone { file_path, line_start: 1, text, reason })
    });
    if !wanted.is_empty() {
        let style = Style::of(code, &leaving.links).unwrap_or_else(|| Style::of_text(text));
        let added = style.statements(&wanted);
        let leads_there =
            |open: &&Open| names.led_by(&plan.from, open.link).as_ref() == Some(&plan.to);
        let there: Vec<Open> = open.iter().filter(leads_there).cloned().collect();
        let mut wanted = wanted;
        if let Some(first) = there.first() {
            for one in &mut wanted {
                one.module.clone_from(&first.link.module);
            }
        }
        let left = extend(&there, wanted, text, &mut edits);
        let at = add_statements(code, &open, &style.statements(&left), style, &mut edits);
        changes.extend(added.into_iter().map(|text| (at, String::new(), text)));
    }
    for &symbol in &arriving.to_export {
        add_keyword(code, symbol, &mut edits);
        let name = code.name(symbol).to_owned();
        let start = code.statements[code.statements_of(symbol)[0]];
        changes.push((range(start).start, name.clone(), format!("export {name}")));
    }
    Ok((Changed { path: plan.from.clone(), before: text, edits, changes }, doubt))
}

/// What the old file still uses, and what it hands on with `--keep-export`.
fn wanted_back(
    names: &Names,
    plan: &Plan,
    leaving: &Leaving,
    keeps_export: bool,
) -> Result<Vec<Wanted>, Problem> {
    let code = leaving.code;
    let used: Vec<SymbolId> = leaving
        .symbols
        .iter()
        .copied()
        .filter(|symbol| leaving.uses_left(*symbol).next().is_some())
        .collect();
    let exported: Vec<(SymbolId, Taken)> = if keeps_export {
        let all = leaving.symbols.iter();
        all.flat_map(|symbol| {
            leaving.exported_as(*symbol).into_iter().map(|taken| (*symbol, taken))
        })
        .collect()
    } else {
        Vec::new()
    };
    if used.is_empty() && exported.is_empty() {
        return Ok(Vec::new());
    }
    let module = name_between(names, plan, leaving, true)?;
    let is_decorator = |kind: &AstKind| matches!(kind, AstKind::Decorator(_));
    let has_decorators = code.statements.iter().any(|span| code.has(*span, is_decorator));
    let wanted = |way, own: String, is_type| Wanted {
        way,
        taken: Taken::Name(own.clone()),
        own,
        is_type,
        is_marked: false,
        module: module.clone(),
        attributes: String::new(),
        note: String::new(),
    };
    let mut all = Vec::new();
    for symbol in used {
        let is_type = code.is_only_a_type(symbol)
            || !has_decorators && leaving.uses_left(symbol).all(|it| it.is_type);
        all.push(wanted(Way::Import, code.name(symbol).to_owned(), is_type));
    }
    for (symbol, taken) in exported {
        if let Taken::Name(name) = taken {
            let is_type = code.is_only_a_type(symbol) || leaving.hides_value(symbol);
            all.push(wanted(Way::Export, name, is_type));
        }
    }
    Ok(all)
}

impl Link {
    pub(super) fn places(&self, is_it: impl Fn(&super::links::Name) -> bool) -> Vec<usize> {
        (0..self.names.len()).filter(|at| is_it(&self.names[*at])).collect()
    }
}
