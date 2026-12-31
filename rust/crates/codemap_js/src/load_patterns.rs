//! Code that loads many files at once: `import.meta.glob`, `require.context`.
//! Reads their patterns, and any text that is put together from constants.

use codemap_text::{LoadPattern, escaped_glob};
use oxc::ast::ast::{
    Argument, ArrayExpressionElement, BinaryOperator, CallExpression, Expression, ImportExpression,
    ObjectPropertyKind, Program, PropertyKey, VariableDeclarator,
};
use oxc::ast_visit::{Visit, walk};
use oxc::str::JSStr;
use rustc_hash::FxHashMap;

/// Stands for a value that isn't known.
pub const VARIABLE: char = '\0';
/// And this one for a value that has folders in it: `slug.join("/")`.
const VARIABLE_PATH: char = '\u{1}';
const DEEPEST: u32 = 9;

/// Whether this can be such a call. Most calls can't, so this is quick.
pub(crate) fn may_load_by_pattern(call: &CallExpression) -> bool {
    let Expression::StaticMemberExpression(callee) = &call.callee else { return false };
    match callee.property.name.as_str() {
        "glob" | "globEager" => matches!(callee.object, Expression::ImportMeta(_)),
        "context" => callee.object.is_specific_id("require"),
        _ => false,
    }
}

pub struct Call<'a> {
    pub at: u32,
    /// `import` or `import.meta.glob`
    pub name: String,
    pub args: Vec<&'a Expression<'a>>,
}

/// The calls of a program, with the constants that they may use.
#[derive(Default)]
pub struct Calls<'a> {
    pub calls: Vec<Call<'a>>,
    /// Nothing for a name that is declared twice.
    constants: FxHashMap<&'a str, Option<&'a Expression<'a>>>,
}

impl<'a> Visit<'a> for Calls<'a> {
    fn visit_call_expression(&mut self, it: &CallExpression<'a>) {
        let it = self.alloc(it);
        self.calls.push(Call {
            at: it.span.start,
            name: name_of(&it.callee),
            args: it.arguments.iter().map_while(Argument::as_expression).collect(),
        });
        walk::walk_call_expression(self, it);
    }

    fn visit_import_expression(&mut self, it: &ImportExpression<'a>) {
        let it = self.alloc(it);
        let (at, name) = (it.span.start, "import".to_owned());
        self.calls.push(Call { at, name, args: vec![&it.source] });
        walk::walk_import_expression(self, it);
    }

    fn visit_variable_declarator(&mut self, it: &VariableDeclarator<'a>) {
        let it = self.alloc(it);
        if let Some(name) = it.id.get_identifier_name() {
            let value = it.init.as_ref();
            self.constants.entry(name.as_str()).and_modify(|known| *known = None).or_insert(value);
        }
        walk::walk_variable_declarator(self, it);
    }
}

impl<'a> Calls<'a> {
    pub fn in_program(program: &Program<'a>) -> Self {
        let mut calls = Self::default();
        calls.visit_program(program);
        calls
    }

    /// Nothing for any other call.
    pub fn load_pattern(&self, call: &Call<'a>) -> Option<LoadPattern> {
        let first = call.args.first()?;
        match &*call.name {
            "import.meta.glob" | "import.meta.globEager" => {
                Some(self.globs(first, call.args.get(1).copied()))
            }
            "require.context" => Some(self.context(first, &call.args[1..])),
            _ => None,
        }
    }

    fn globs(&self, list: &'a Expression<'a>, options: Option<&'a Expression<'a>>) -> LoadPattern {
        let texts: Vec<String> = match self.value_of(list, 0) {
            Some(Expression::ArrayExpression(list)) => list
                .elements
                .iter()
                .map(|item| match item {
                    ArrayExpressionElement::SpreadElement(_)
                    | ArrayExpressionElement::Elision(_) => VARIABLE.to_string(),
                    item => one_variable(&self.text_of(item.to_expression(), 0)),
                })
                .collect(),
            _ => vec![one_variable(&self.text_of(list, 0))],
        };
        let base = options.and_then(|options| self.field_of(options, "base", 0));
        let base = base.map_or_default(|base| one_variable(&self.text_of(base, 0)));
        let from_base = |text: &String| match (text.strip_prefix('!'), &*base) {
            (_, "") => text.clone(),
            (Some(left_out), base) => format!("!{}", below(base, left_out)),
            (None, base) => below(base, text),
        };
        let texts: Vec<String> = texts.iter().map(from_base).collect();
        LoadPattern {
            is_open: texts.iter().any(|text| text.contains(VARIABLE)),
            patterns: texts
                .iter()
                .map(|text| below_variable(text))
                .filter(|glob| !glob.is_empty())
                .collect(),
            names: None,
        }
    }

    /// `require.context(folder, isDeep, names)`
    fn context(&self, folder: &'a Expression<'a>, others: &[&'a Expression<'a>]) -> LoadPattern {
        let text = one_variable(&self.text_of(folder, 0));
        let is_deep =
            !matches!(others.first(), Some(Expression::BooleanLiteral(deep)) if !deep.value);
        let names = others.get(1).and_then(|names| match self.value_of(names, 0) {
            Some(Expression::RegExpLiteral(names)) => {
                Some(format!("/{}/{}", names.regex.pattern.text, names.regex.flags))
            }
            _ => None,
        });
        let stars = if is_deep { "**" } else { "*" };
        LoadPattern {
            is_open: text.contains(VARIABLE) || others.len() > 1 && names.is_none(),
            patterns: vec![format!("{}/{stars}", as_glob(text.trim_end_matches('/')))],
            names,
        }
    }

    /// Follows constants, and the fields of objects that they hold.
    fn value_of(&self, node: &'a Expression<'a>, depth: u32) -> Option<&'a Expression<'a>> {
        if depth > DEEPEST {
            return None;
        }
        match node {
            Expression::Identifier(name) => {
                let value = (*self.constants.get(name.name.as_str())?)?;
                self.value_of(value, depth + 1)
            }
            Expression::StaticMemberExpression(member) => {
                self.field_of(&member.object, member.property.name.as_str(), depth + 1)
            }
            Expression::ComputedMemberExpression(member) => match &member.expression {
                Expression::StringLiteral(name) => {
                    self.field_of(&member.object, name.value.as_str()?, depth + 1)
                }
                _ => None,
            },
            node => Some(node),
        }
    }

    fn field_of(
        &self,
        object: &'a Expression<'a>,
        name: &str,
        depth: u32,
    ) -> Option<&'a Expression<'a>> {
        let Some(Expression::ObjectExpression(object)) = self.value_of(object, depth) else {
            return None;
        };
        object.properties.iter().find_map(|property| match property {
            ObjectPropertyKind::ObjectProperty(property) if key_of(&property.key) == Some(name) => {
                self.value_of(&property.value, depth + 1)
            }
            _ => None,
        })
    }

    pub fn text_of(&self, from: &'a Expression<'a>, depth: u32) -> String {
        let unknown = || VARIABLE.to_string();
        if depth > DEEPEST {
            return unknown();
        }
        if matches!(&*name_of(from), "__dirname" | "import.meta.dirname") {
            return ".".to_owned();
        }
        match self.value_of(from, 0) {
            Some(Expression::StringLiteral(text)) => {
                text.value.as_str().map_or_else(unknown, str::to_owned)
            }
            Some(Expression::TemplateLiteral(template)) => {
                let mut text = String::new();
                for (index, part) in template.quasis.iter().enumerate() {
                    let cooked = part.value.cooked.and_then(JSStr::as_str);
                    text.push_str(cooked.unwrap_or_default());
                    if let Some(value) = template.expressions.get(index) {
                        text.push_str(&self.text_of(value, depth + 1));
                    }
                }
                text
            }
            Some(Expression::BinaryExpression(sum)) if sum.operator == BinaryOperator::Addition => {
                self.text_of(&sum.left, depth + 1) + &self.text_of(&sum.right, depth + 1)
            }
            Some(Expression::CallExpression(call)) if joins_folders(call) => {
                VARIABLE_PATH.to_string()
            }
            Some(Expression::CallExpression(call)) if is_join(&name_of(&call.callee)) => {
                let args: Vec<_> =
                    call.arguments.iter().map_while(Argument::as_expression).collect();
                self.joined(&args, depth)
            }
            _ => unknown(),
        }
    }

    pub fn joined(&self, args: &[&'a Expression<'a>], depth: u32) -> String {
        let parts: Vec<String> = args.iter().map(|arg| self.text_of(arg, depth + 1)).collect();
        parts.join("/")
    }
}

/// `slug.join("/")` of a list. `path.join("/")` would be no use of a path.
fn joins_folders(call: &CallExpression) -> bool {
    let is_of_a_list = matches!(&call.callee, Expression::StaticMemberExpression(callee)
        if callee.property.name == "join" && !callee.object.is_specific_id("path"));
    let [Argument::StringLiteral(between)] = call.arguments.as_slice() else { return false };
    is_of_a_list && between.value.as_str() == Some("/")
}

pub fn is_join(name: &str) -> bool {
    matches!(name.rsplit('.').next(), Some("join" | "resolve"))
}

fn key_of<'a>(key: &PropertyKey<'a>) -> Option<&'a str> {
    match key {
        PropertyKey::StaticIdentifier(name) => Some(name.name.as_str()),
        PropertyKey::StringLiteral(name) => name.value.as_str(),
        _ => None,
    }
}

/// `path.join` for the callee of `path.join(…)`. `?` for what has no name.
fn name_of(node: &Expression) -> String {
    match node {
        Expression::Identifier(name) => name.name.to_string(),
        Expression::ImportMeta(_) => "import.meta".to_owned(),
        Expression::StaticMemberExpression(member) => {
            format!("{}.{}", name_of(&member.object), member.property.name)
        }
        Expression::ComputedMemberExpression(member) => format!("{}.?", name_of(&member.object)),
        _ => "?".to_owned(),
    }
}

/// `./a` and `../a` count from `base`, everything else from its own place.
fn below(base: &str, text: &str) -> String {
    if !text.starts_with("./") && !text.starts_with("../") {
        return text.to_owned();
    }
    let start = if base.starts_with(['.', '/', VARIABLE]) { "" } else { "./" };
    format!("{start}{}/{}", base.trim_end_matches('/'), text.trim_start_matches("./"))
}

/// A pattern with a value that isn't known takes everything below that place.
fn below_variable(glob: &str) -> String {
    let Some(variable) = glob.find(VARIABLE) else {
        return glob.to_owned();
    };
    let start = &glob[..glob[..variable].rfind('/').map_or(0, |slash| slash + 1)];
    if start.is_empty() || start.starts_with('!') { String::new() } else { format!("{start}**") }
}

/// These patterns take everything below a value anyway.
fn one_variable(text: &str) -> String {
    text.replace(VARIABLE_PATH, "\0")
}

/// A path in which a value isn't known, as a pattern.
pub fn as_glob(text: &str) -> String {
    let mut glob = String::new();
    let text = escaped_glob(text).replace(&format!("/{VARIABLE_PATH}"), "/**/\0");
    for part in one_variable(&text).split_inclusive(VARIABLE) {
        match part.strip_suffix(VARIABLE) {
            Some("") if glob.ends_with('*') => {}
            Some(part) => glob.extend([part, "*"]),
            None => glob.push_str(part),
        }
    }
    glob
}
