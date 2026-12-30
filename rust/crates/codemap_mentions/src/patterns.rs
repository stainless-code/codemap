//! Code and commands that load many files at once: `import.meta.glob`,
//! `require.context`, `import(`./${name}`)`, `node scripts/*.js`.

use std::sync::LazyLock;

use codemap_js::oxc::ast::ast::{
    Argument, ArrayExpressionElement, BinaryOperator, CallExpression, Expression, ImportExpression,
    ObjectPropertyKind, PropertyKey, VariableDeclarator,
};
use codemap_js::oxc::ast_visit::{Visit, walk};
use codemap_js::oxc::str::JSStr;
use codemap_js::{Allocator, Source};
use codemap_modules::paths::{folder_of, join};
use codemap_text::js;
use regex::Regex;
use rustc_hash::FxHashMap;

use crate::names::{Fitting, IsNamed, Names};
use crate::{Place, commands};

/// Stands for a value that isn't known.
const VARIABLE: char = '\0';
const ENDING: &str = ".{ts,tsx,js,jsx,mts,mjs,cts,cjs}";
const DEEPEST: u32 = 9;

fn pattern(text: &str) -> Regex {
    Regex::new(text).expect("a valid pattern")
}

pub(crate) fn has_commands(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    let is_yaml = || {
        let stem = name.strip_suffix(".yml").or_else(|| name.strip_suffix(".yaml"));
        stem.is_some_and(|stem| !stem.ends_with("lock"))
    };
    matches!(name, "package.json" | "project.json" | "deno.json" | "justfile")
        || ["Dockerfile", "Makefile", "Procfile"].iter().any(|start| name.starts_with(start))
        || [".sh", ".toml"].iter().any(|end| name.ends_with(end))
        || is_yaml()
}

pub(crate) fn uses_in_config(text: &str, named_in: &str, names: &Names) -> Vec<Place> {
    static COMMAND: LazyLock<Regex> = LazyLock::new(|| {
        pattern(
            r#"(?:^|[^A-Za-z0-9_.-])((node|nodemon|bun|deno|tsx|ts-node|esbuild|tsup)[ \t"',\[]+([^\n`&|;<>]*))"#,
        )
    });
    static WORD: LazyLock<Regex> =
        LazyLock::new(|| pattern(r#"^["'\\\[]*([A-Za-z0-9_./*{@][^"'\\]*)"#));
    static HANDLER: LazyLock<Regex> = LazyLock::new(|| {
        pattern(r#"(?i)\bhandler["']?:\s*["']?([A-Za-z0-9_@./-]+)\.[A-Za-z0-9_]+"#)
    });
    let mut places = Vec::new();
    for command in COMMAND.captures_iter(text) {
        let at = command.get(1).expect("it isn't optional").start();
        let mut option = "";
        // In JSON on one line, the next script starts with its name.
        let words = command[3].split("\":").next().unwrap_or_default();
        for part in words.split(js::is_space) {
            let is_watched = commands::is_watched(&command[2], option);
            option = part;
            if let Some(word) = WORD.captures(part).filter(|_| !is_watched) {
                places.push(Place { at, paths: names.files_run_by(&word[1], named_in) });
            }
        }
    }
    for handler in HANDLER.captures_iter(text) {
        let at = handler.get(0).expect("the whole match").start();
        let paths = names.files_named(&format!("./{}", &handler[1]), named_in);
        places.push(Place { at, paths });
    }
    places
}

pub(crate) fn uses(text: &str, named_in: &str, names: &Names) -> Vec<Place> {
    if !may_have_patterns(text) {
        return Vec::new();
    }
    let arena = Allocator::new();
    let source = Source::read(&arena, named_in, text)
        .or_else(|| Source::read_script_parts(&arena, named_in, text));
    let Some(source) = source else {
        return Vec::new();
    };
    source.walk(|program| {
        let mut calls = Calls::default();
        calls.visit_program(program);
        let reader = Reader { constants: &calls.constants };
        let home = Home { folder: folder_of(named_in), package: names.package_of(named_in) };
        let mut places = Vec::new();
        for call in &calls.calls {
            for fitting in reader.uses_of(call, &home) {
                let paths = names.files_fitting(&fitting);
                places.push(Place { at: call.at as usize, paths });
            }
        }
        places
    })
}

/// Most files have none, and parsing takes time.
fn may_have_patterns(code: &str) -> bool {
    static META: LazyLock<Regex> = LazyLock::new(|| pattern(r"import\.meta\.(?:glob|dirname)"));
    static JOIN: LazyLock<Regex> = LazyLock::new(|| {
        pattern(r"\b(?:join|resolve)\([^()]*,\s*(?:[A-Za-z0-9_.]+\s*[,)+]|`[^`]*\$)")
    });
    static LOAD: LazyLock<Regex> = LazyLock::new(|| {
        pattern(
            r#"\brequire\.context\(|\b(?:import|require)\(\s*(?:/\*[^*]*\*/\s*)?(?:`[^`]*\$|["'][^"'\n]*["']\s*\+)"#,
        )
    });
    code.contains("import.meta.") && META.is_match(code)
        || code.contains("__dirname") && JOIN.is_match(code)
        || LOAD.is_match(code)
}

struct Call<'a> {
    at: u32,
    /// `import` or `import.meta.glob`
    name: String,
    args: Vec<&'a Expression<'a>>,
}

#[derive(Default)]
struct Calls<'a> {
    calls: Vec<Call<'a>>,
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

/// Where a file is, for the patterns in it.
struct Home<'a> {
    folder: &'a str,
    package: &'a str,
}

struct Reader<'c, 'a> {
    constants: &'c FxHashMap<&'a str, Option<&'a Expression<'a>>>,
}

impl<'a> Reader<'_, 'a> {
    fn uses_of(&self, call: &Call<'a>, home: &Home) -> Vec<Fitting<'a>> {
        let Some(first) = call.args.first() else {
            return Vec::new();
        };
        let fitting = |places| vec![Fitting { places, is_named: None }];
        match &*call.name {
            "import.meta.glob" | "import.meta.globEager" => self.globs(first, home),
            "require.context" => vec![self.context(first, &call.args[1..], home)],
            "import" | "require" if !is_literal(first) => {
                fitting(home.with_endings(&as_glob(&self.text_of(first, 0))))
            }
            name if is_join(name) => {
                let joined = self.joined(&call.args, 0);
                let is_relative = joined.starts_with('.')
                    && joined[1..].contains(|c: char| c.is_ascii_alphanumeric() || c == '_');
                if is_relative { fitting(home.with_endings(&as_glob(&joined))) } else { Vec::new() }
            }
            _ => Vec::new(),
        }
    }

    fn globs(&self, list: &'a Expression<'a>, home: &Home) -> Vec<Fitting<'a>> {
        let texts: Vec<String> = match self.value_of(list, 0) {
            Some(Expression::ArrayExpression(list)) => list
                .elements
                .iter()
                .map(|item| match item {
                    ArrayExpressionElement::SpreadElement(_)
                    | ArrayExpressionElement::Elision(_) => VARIABLE.to_string(),
                    item => self.text_of(item.to_expression(), 0),
                })
                .collect(),
            _ => vec![self.text_of(list, 0)],
        };
        let globs: Vec<String> = texts.iter().map(|text| below_variable(text)).collect();
        let excluded: Vec<String> = globs
            .iter()
            .filter_map(|glob| glob.strip_prefix('!'))
            .flat_map(|glob| home.places(glob))
            .map(|place| format!("!{place}"))
            .collect();
        let with_excluded = |place: String| [vec![place], excluded.clone()].concat();
        let fitting = |glob: &String| Fitting {
            places: home.places(glob).into_iter().map(with_excluded).collect(),
            is_named: None,
        };
        globs.iter().map(fitting).collect()
    }

    /// `require.context(folder, isDeep, names)`
    fn context(
        &self,
        folder: &'a Expression<'a>,
        others: &[&'a Expression<'a>],
        home: &Home,
    ) -> Fitting<'a> {
        let text = self.text_of(folder, 0);
        let is_deep =
            !matches!(others.first(), Some(Expression::BooleanLiteral(deep)) if !deep.value);
        let names = others.get(1).and_then(|names| match names {
            Expression::RegExpLiteral(names) => {
                let flags = names.regex.flags.to_string();
                regress::Regex::with_flags(names.regex.pattern.text.as_str(), &*flags).ok()
            }
            _ => None,
        });
        let start = if text.starts_with('.') {
            join(&join("/", home.folder), &text)
        } else {
            // Without the alias in front.
            text.find('/').map_or_else(String::new, |slash| text[slash..].to_owned())
        };
        let start = join(&start, "/");
        let stars = if is_deep { "**" } else { "*" };
        let places = home.places(&as_glob(&text));
        Fitting {
            places: places.into_iter().map(|place| vec![format!("{place}/{stars}")]).collect(),
            is_named: names.map(|names| -> IsNamed {
                Box::new(move |path| {
                    let path = format!("/{path}");
                    let inside = path.find(&start).map_or(&*path, |at| &path[at + start.len()..]);
                    names.find(&format!("./{inside}")).is_some()
                })
            }),
        }
    }

    /// Follows constants, and the fields of objects that they hold.
    fn value_of(&self, node: &'a Expression<'a>, depth: u32) -> Option<&'a Expression<'a>> {
        if depth > DEEPEST {
            return None;
        }
        let (object, name) = match node {
            Expression::Identifier(name) => {
                let value = (*self.constants.get(name.name.as_str())?)?;
                return self.value_of(value, depth + 1);
            }
            Expression::StaticMemberExpression(member) => {
                (&member.object, member.property.name.as_str())
            }
            Expression::ComputedMemberExpression(member) => match &member.expression {
                Expression::StringLiteral(name) => (&member.object, name.value.as_str()?),
                _ => return None,
            },
            node => return Some(node),
        };
        let Some(Expression::ObjectExpression(object)) = self.value_of(object, depth + 1) else {
            return None;
        };
        object.properties.iter().find_map(|property| match property {
            ObjectPropertyKind::ObjectProperty(property) if key_of(&property.key) == Some(name) => {
                self.value_of(&property.value, depth + 1)
            }
            _ => None,
        })
    }

    fn text_of(&self, from: &'a Expression<'a>, depth: u32) -> String {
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
            Some(Expression::CallExpression(call)) if is_join(&name_of(&call.callee)) => {
                let args: Vec<_> =
                    call.arguments.iter().map_while(Argument::as_expression).collect();
                self.joined(&args, depth)
            }
            _ => unknown(),
        }
    }

    fn joined(&self, args: &[&'a Expression<'a>], depth: u32) -> String {
        let parts: Vec<String> = args.iter().map(|arg| self.text_of(arg, depth + 1)).collect();
        parts.join("/")
    }
}

impl Home<'_> {
    /// Where a pattern can lead. A `/` in front means the package, `@/` often
    /// its `src`.
    fn places(&self, glob: &str) -> Vec<String> {
        let package = escaped(self.package);
        if glob.starts_with('.') {
            return vec![join(&escaped(self.folder), glob)];
        }
        if let Some(rest) = glob.strip_prefix('/') {
            return vec![join(&package, glob), rest.to_owned()];
        }
        if glob.starts_with("**") {
            return vec![glob.to_owned()];
        }
        let plain = glob.strip_prefix('\\').unwrap_or(glob);
        let is_alias = plain.starts_with(['@', '~', '#', '$']);
        match plain.find('/').filter(|slash| is_alias && plain.len() > slash + 1) {
            Some(slash) => ["src", "", "**"]
                .map(|start| join(&join(&package, start), &plain[slash..]))
                .to_vec(),
            None => Vec::new(),
        }
    }

    /// A path in code can leave out the ending, and lead to an `index`.
    fn with_endings(&self, glob: &str) -> Vec<Vec<String>> {
        let with_endings = |place: String| {
            let ending = place.rsplit_once('.').map_or("", |(_, ending)| ending);
            match ending.strip_prefix(['c', 'm']).unwrap_or(ending) {
                "ts" | "tsx" => vec![place],
                "js" | "jsx" => {
                    let start = &place[..place.len() - ending.len() - 1];
                    vec![format!("{start}{ENDING}"), format!("{start}/index{ENDING}")]
                }
                _ => vec![format!("{place}{ENDING}"), format!("{place}/index{ENDING}")],
            }
        };
        self.places(glob).into_iter().map(with_endings).collect()
    }
}

fn is_literal(node: &Expression) -> bool {
    matches!(
        node,
        Expression::StringLiteral(_)
            | Expression::NumericLiteral(_)
            | Expression::BooleanLiteral(_)
            | Expression::NullLiteral(_)
            | Expression::BigIntLiteral(_)
            | Expression::RegExpLiteral(_)
    )
}

fn is_join(name: &str) -> bool {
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

/// A pattern with a value that isn't known takes everything below that place.
fn below_variable(glob: &str) -> String {
    let Some(variable) = glob.find(VARIABLE) else {
        return glob.to_owned();
    };
    let start = &glob[..glob[..variable].rfind('/').map_or(0, |slash| slash + 1)];
    if start.is_empty() || start.starts_with('!') { String::new() } else { format!("{start}**") }
}

fn escaped(text: &str) -> String {
    let mut escaped = String::new();
    for c in text.chars() {
        if r"()[]{}!*?+@|\".contains(c) {
            escaped.push('\\');
        }
        escaped.push(c);
    }
    escaped
}

fn as_glob(text: &str) -> String {
    let mut glob = String::new();
    for part in escaped(text).split_inclusive(VARIABLE) {
        match part.strip_suffix(VARIABLE) {
            Some("") if glob.ends_with('*') => {}
            Some(part) => glob.extend([part, "*"]),
            None => glob.push_str(part),
        }
    }
    glob
}
