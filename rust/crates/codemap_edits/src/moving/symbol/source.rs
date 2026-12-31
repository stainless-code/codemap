//! What leaves the old file, and why it sometimes can't.

use codemap_js::Allocator;
use codemap_js::oxc::ast::AstKind;
use codemap_js::oxc::ast::ast::{
    Declaration, ExportDefaultDeclarationKind, Expression, Statement, VariableDeclarationKind,
};
use codemap_js::oxc::semantic::SymbolId;
use codemap_js::oxc::span::Span;
use codemap_modules::split_ending;

use super::super::plan::refuse;
use super::code::{Code, Use};
use super::links::{Link, Name, Taken, links_of, lists_of};
use super::plan::Plan;
use crate::Problem;
use crate::sources::is_module_statement;

pub(super) struct Leaving<'c, 's, 'a> {
    pub(super) code: &'c Code<'s, 'a>,
    pub(super) links: Vec<Link>,
    /// `export { a }`
    pub(super) lists: Vec<Link>,
    pub(super) symbols: Vec<SymbolId>,
    /// The places of the statements that leave, in order.
    pub(super) moved: Vec<usize>,
}

impl<'c, 's, 'a> Leaving<'c, 's, 'a> {
    pub(super) fn of(
        arena: &Allocator,
        code: &'c Code<'s, 'a>,
        plan: &Plan,
    ) -> Result<Self, Problem> {
        check_module(code)?;
        if let Some(line) = exports_silently(code) {
            return refuse(format!(
                "{}:{line} has no word `export`, but in a declaration file everybody can import it.",
                code.path
            ));
        }
        let links = links_of(arena, code);
        let lists = lists_of(code);
        let mut leaving = Self { code, links, lists, symbols: Vec::new(), moved: Vec::new() };
        for name in &plan.symbols {
            let symbol = leaving.find(name)?;
            leaving.symbols.push(symbol);
        }
        leaving.symbols.sort_unstable();
        leaving.symbols.dedup();
        leaving.moved = leaving.statements_with(&leaving.symbols);
        leaving.check_statements()?;
        leaving.check_code()?;
        leaving.check_helpers(plan)?;
        Ok(leaving)
    }

    fn find(&self, name: &str) -> Result<SymbolId, Problem> {
        let path = self.code.path;
        let Some(symbol) = self.code.find(name) else {
            let exported = self.lists.iter().flat_map(|list| &list.names);
            let own = exported.filter(|it| it.own == name).find_map(|it| match &it.taken {
                Taken::Name(own) => Some(own),
                _ => None,
            });
            return refuse(match own {
                Some(own) => {
                    format!("{path} exports {name}, but calls it {own}. Name {path}#{own}.")
                }
                None => format!("{path} doesn't declare {name} at its top level."),
            });
        };
        if self.code.is_import(symbol) {
            let link = self
                .links
                .iter()
                .find(|link| link.names.iter().any(|it| it.symbol == Some(symbol)));
            let module = link.map_or("", |link| &link.module);
            return refuse(format!("{path} only imports {name} from \"{module}\"."));
        }
        Ok(symbol)
    }

    /// Those that declare the symbols, and those that complete them.
    fn statements_with(&self, symbols: &[SymbolId]) -> Vec<usize> {
        let own = symbols.iter().flat_map(|symbol| self.code.statements_of(*symbol));
        let completing = (0..self.code.statements.len())
            .filter(|at| self.code.completes(*at).is_some_and(|symbol| symbols.contains(&symbol)));
        let mut all: Vec<usize> = own.chain(completing).collect();
        all.sort_unstable();
        all.dedup();
        all
    }

    pub(super) fn goes(&self, statement: usize) -> bool {
        self.moved.binary_search(&statement).is_ok()
    }

    /// What the moved code uses.
    pub(super) fn uses(&self) -> impl Iterator<Item = &Use<'a>> {
        self.code.uses.iter().filter(|it| self.goes(it.statement))
    }

    /// Where the rest of the file uses a symbol, but for a list of exports.
    pub(super) fn uses_left(&self, symbol: SymbolId) -> impl Iterator<Item = &Use<'a>> {
        let uses = self.code.uses.iter().filter(move |it| it.symbol == Some(symbol));
        uses.filter(|it| !it.is_export && !self.goes(it.statement))
    }

    /// As others import it.
    pub(super) fn exported_as(&self, symbol: SymbolId) -> Vec<Taken> {
        let name = self.code.name(symbol);
        let mut all = Vec::new();
        if self.has_keyword(symbol) {
            all.push(Taken::Name(name.to_owned()));
        }
        for own in self.lists.iter().flat_map(|list| &list.names) {
            if matches!(&own.taken, Taken::Name(local) if local == name) {
                all.push(if own.own == "default" {
                    Taken::Default
                } else {
                    Taken::Name(own.own.clone())
                });
            }
        }
        if self.default_export().is_some_and(|own| own == symbol) {
            all.push(Taken::Default);
        }
        all
    }

    /// `export type { a }` for something that has a value too.
    pub(super) fn hides_value(&self, symbol: SymbolId) -> bool {
        let name = self.code.name(symbol);
        let is_it = |own: &&Name| matches!(&own.taken, Taken::Name(local) if local == name);
        let mut own = self.lists.iter().flat_map(|list| {
            let names = list.names.iter().filter(is_it);
            names.map(|name| list.is_type || name.is_type)
        });
        !self.code.is_only_a_type(symbol)
            && !self.has_keyword(symbol)
            && own.clone().next().is_some()
            && own.all(|is_type| is_type)
    }

    pub(super) fn has_keyword(&self, symbol: SymbolId) -> bool {
        self.code.statements_of(symbol).iter().any(|at| self.is_export(*at))
    }

    fn is_export(&self, statement: usize) -> bool {
        matches!(self.code.program().body[statement], Statement::ExportDeclaration(_))
    }

    /// The declarations of a symbol that need the word `export` for these uses. A
    /// type can have it while the value of the same name has none.
    pub(super) fn to_export(&self, symbol: SymbolId, uses: &[&Use]) -> Vec<usize> {
        let mut all = self.code.statements_of(symbol);
        if self.has_keyword(symbol) {
            let is_needed = |at: usize| {
                let is_type = matches!(
                    self.code.program().body[at],
                    Statement::TSTypeAliasDeclaration(_) | Statement::TSInterfaceDeclaration(_)
                );
                uses.iter().any(|it| (it.is_type && !it.is_typeof) == is_type)
            };
            all.retain(|at| !self.is_export(*at) && is_needed(*at));
        }
        all
    }

    /// `export default a`, also with the declaration.
    fn default_export(&self) -> Option<SymbolId> {
        self.code.program().body.iter().find_map(|statement| {
            let Statement::ExportDefaultDeclaration(it) = statement else { return None };
            let name = match &it.declaration {
                ExportDefaultDeclarationKind::Identifier(name) => name.name.as_str(),
                ExportDefaultDeclarationKind::FunctionDeclaration(it) => {
                    it.id.as_ref()?.name.as_str()
                }
                ExportDefaultDeclarationKind::ClassDeclaration(it) => it.id.as_ref()?.name.as_str(),
                ExportDefaultDeclarationKind::TSInterfaceDeclaration(it) => it.id.name.as_str(),
                _ => return None,
            };
            self.code.find(name)
        })
    }

    /// The names of a link in another file that leave with the moved code.
    pub(super) fn places_in(&self, link: &Link) -> Vec<usize> {
        let exported: Vec<Taken> =
            self.symbols.iter().flat_map(|symbol| self.exported_as(*symbol)).collect();
        link.places(|name| exported.contains(&name.taken))
    }

    fn place(&self, span: Span) -> String {
        format!("{}:{}", self.code.path, self.code.line(span.start))
    }

    fn check_statements(&self) -> Result<(), Problem> {
        let code = self.code;
        for &symbol in &self.symbols {
            if self.exported_as(symbol).contains(&Taken::Default) {
                return refuse(format!(
                    "{} is the default export of {}, and an import of that names no symbol.",
                    code.name(symbol),
                    code.path
                ));
            }
        }
        for &at in &self.moved {
            let statement = &code.program().body[at];
            let declaration = match statement {
                Statement::ExportDeclaration(it) => Some(&it.declaration),
                statement => statement.as_declaration(),
            };
            let can_move = match declaration {
                Some(Declaration::VariableDeclaration(it)) => !matches!(
                    it.kind,
                    VariableDeclarationKind::Using | VariableDeclarationKind::AwaitUsing
                ),
                Some(
                    Declaration::TSExternalModuleDeclaration(_)
                    | Declaration::TSGlobalDeclaration(_)
                    | Declaration::TSImportEqualsDeclaration(_),
                ) => false,
                Some(_) => true,
                None => code.completes(at).is_some(),
            };
            let place = self.place(code.statements[at]);
            if !can_move {
                return refuse(format!("{place} is no declaration that can move."));
            }
            let others: Vec<&str> = code
                .declared_in(at)
                .into_iter()
                .filter(|symbol| !self.symbols.contains(symbol))
                .map(|symbol| code.name(symbol))
                .collect();
            if !others.is_empty() {
                return refuse(format!(
                    "{place} declares {} in the same statement.",
                    others.join(", ")
                ));
            }
        }
        Ok(())
    }

    /// Code that means something else in another file.
    fn check_code(&self) -> Result<(), Problem> {
        let code = self.code;
        for &at in &self.moved {
            let span = code.statements[at];
            if let Some(own) = code.own_this(span) {
                return refuse(format!("{} uses `this` of the file.", self.place(own)));
            }
            let is_about_file = |kind: &AstKind| {
                let AstKind::StaticMemberExpression(member) = kind else { return false };
                matches!(member.object, Expression::ImportMeta(_)) && member.property.name != "env"
            };
            if let Some(own) = code.find_node(span, is_about_file) {
                let text = own.source_text(code.text());
                return refuse(format!(
                    "{} uses `{text}`, which says something else in another file.",
                    self.place(own)
                ));
            }
        }
        for it in self.uses() {
            if it.symbol.is_none()
                && matches!(it.name, "__dirname" | "__filename" | "module" | "exports")
            {
                return refuse(format!(
                    "{} uses `{}`, which says something else in another file.",
                    self.place(it.span),
                    it.name
                ));
            }
        }
        for it in code.uses.iter().filter(|it| it.is_write) {
            let Some(symbol) = it.symbol else { continue };
            let is_moved = self.symbols.contains(&symbol);
            if is_moved != self.goes(it.statement) {
                let stays = if is_moved { "" } else { " and stays there" };
                return refuse(format!(
                    "{} gives {} a new value{stays}. An import can't do that.",
                    self.place(it.span),
                    it.name
                ));
            }
        }
        Ok(())
    }

    /// What only the moved code uses, and nobody outside can see, would be cut off
    /// from it. Whoever asked says whether it goes along.
    fn check_helpers(&self, plan: &Plan) -> Result<(), Problem> {
        let code = self.code;
        let own_symbols = |statements: &[usize]| -> Vec<SymbolId> {
            let uses = code.uses.iter().filter(|it| statements.contains(&it.statement));
            let mut all: Vec<SymbolId> = uses
                .filter_map(|it| it.symbol)
                .filter(|symbol| !code.is_import(*symbol) && !self.symbols.contains(symbol))
                .filter(|symbol| self.exported_as(*symbol).is_empty())
                .collect();
            all.sort_unstable();
            all.dedup();
            all
        };
        let mut helpers = own_symbols(&self.moved);
        loop {
            let more = own_symbols(&self.statements_with(&helpers));
            let known = helpers.len();
            helpers.extend(more);
            helpers.sort_unstable();
            helpers.dedup();
            if helpers.len() == known {
                break;
            }
        }
        loop {
            let along = self.statements_with(&helpers);
            let is_used_elsewhere = |symbol: &SymbolId| {
                let mut uses = code.uses.iter().filter(|it| it.symbol == Some(*symbol));
                uses.any(|it| !self.goes(it.statement) && !along.contains(&it.statement))
            };
            let known = helpers.len();
            helpers.retain(|symbol| !is_used_elsewhere(symbol));
            if helpers.len() == known {
                break;
            }
        }
        if helpers.is_empty() {
            return Ok(());
        }
        let names = |symbols: &[SymbolId]| -> Vec<&str> {
            symbols.iter().map(|symbol| code.name(*symbol)).collect()
        };
        let all = [&*self.symbols, &*helpers].concat();
        refuse(format!(
            "only the moved code uses {} of {}. Move them together: {}",
            names(&helpers).join(", "),
            code.path,
            plan.command(&names(&all))
        ))
    }
}

/// Whether the names of a file are its own, and others import them one by one.
pub(super) fn check_module(code: &Code) -> Result<(), Problem> {
    let path = code.path;
    let body = &code.program().body;
    if !body.iter().any(is_module_statement) {
        return refuse(format!(
            "{path} neither imports nor exports anything, so other files may use its names without an import."
        ));
    }
    if body.iter().any(|it| matches!(it, Statement::TSExportAssignment(_))) {
        return refuse(format!("{path} exports one value with `export =`."));
    }
    Ok(())
}

/// In a `.d.ts` without `export {}`, every declaration is exported. Gives the line
/// of the first one that doesn't say so.
fn exports_silently(code: &Code) -> Option<u32> {
    let body = &code.program().body;
    let is_list = |it: &Statement| {
        matches!(it, Statement::ExportNamedDeclaration(_) | Statement::ExportDefaultDeclaration(_))
    };
    if !split_ending(code.path).1.starts_with(".d.") || body.iter().any(is_list) {
        return None;
    }
    let silent = body.iter().position(|it| it.as_declaration().is_some())?;
    Some(code.line(code.statements[silent].start))
}
