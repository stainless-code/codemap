//! Code and commands that load many files at once: `import.meta.glob`,
//! `require.context`, `import(`./${name}`)`, `node scripts/*.js`.

use std::sync::LazyLock;

use codemap_js::load_patterns::{Call, Calls, VARIABLE, as_glob, is_join};
use codemap_js::oxc::ast::ast::Expression;
use codemap_js::{Allocator, Source};
use codemap_modules::load_patterns::{NameTest, places, places_of};
use codemap_modules::paths::{join, name_of};
use codemap_text::{escaped_glob, js};
use regex::Regex;

use crate::names::{Fitting, Names, ORDINARY};
use crate::{Place, commands};

const ENDING: &str = ".{ts,tsx,js,jsx,mts,mjs,cts,cjs}";

fn pattern(text: &str) -> Regex {
    Regex::new(text).expect("a valid pattern")
}

pub(crate) fn has_commands(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    let is_yaml = || {
        let stem = name.strip_suffix(".yml").or_else(|| name.strip_suffix(".yaml"));
        stem.is_some_and(|stem| !stem.ends_with("lock"))
    };
    matches!(name, "package.json" | "project.json" | "deno.json" | "deno.jsonc" | "justfile")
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
                places.push(Place::new(at, names.files_run_by(&word[1], named_in)));
            }
        }
    }
    for Handler { at, module, .. } in handlers(text) {
        places.push(Place::new(at, names.files_named(&format!("./{module}"), named_in)));
    }
    places
}

/// `handler: src/jobs/clean.run`, as services write it that run one function.
pub(crate) struct Handler<'a> {
    pub at: usize,
    /// Without an extension.
    pub module: &'a str,
    pub export: &'a str,
}

pub(crate) fn handlers(text: &str) -> impl Iterator<Item = Handler<'_>> {
    static HANDLER: LazyLock<Regex> = LazyLock::new(|| {
        pattern(r#"(?i)\bhandler["']?:\s*["']?([A-Za-z0-9_@./-]+)\.([A-Za-z0-9_]+)"#)
    });
    HANDLER.captures_iter(text).map(|found| {
        let at = found.get(0).map_or(0, |all| all.start());
        let (_, [module, export]) = found.extract();
        Handler { at, module, export }
    })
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
        let calls = Calls::in_program(program);
        let home = Home { file: named_in, package: names.package_of(named_in) };
        let mut places = Vec::new();
        for call in &calls.calls {
            let at = call.at as usize;
            for fitting in uses_of(&calls, call, &home) {
                places.push(Place::new(at, names.files_fitting(&fitting)));
            }
            if let Some(fitting) = below_unknown_start(&calls, call, &home) {
                let paths = names.in_one_folder(&names.files_fitting(&fitting), named_in);
                places.push(Place { at, paths, is_string: true });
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
    // `join(base, "workers", …)`
    static BELOW: LazyLock<Regex> = LazyLock::new(|| {
        pattern(r#"\b(?:join|resolve)\(\s*[A-Za-z0-9_.]+\s*,\s*["'][A-Za-z0-9_./-]+["']\s*,"#)
    });
    static LOAD: LazyLock<Regex> = LazyLock::new(|| {
        pattern(
            r#"\brequire\.context\(|\b(?:import|require)\(\s*(?:/\*[^*]*\*/\s*)?(?:`[^`]*\$|["'][^"'\n]*["']\s*\+)"#,
        )
    });
    code.contains("import.meta.") && META.is_match(code)
        || code.contains("__dirname") && JOIN.is_match(code)
        || BELOW.is_match(code)
        || LOAD.is_match(code)
}

/// Where a file is, for the patterns in it.
struct Home<'a> {
    file: &'a str,
    package: &'a str,
}

/// The files that one call loads. The first place with a file counts.
fn uses_of<'a>(calls: &Calls<'a>, call: &Call<'a>, home: &Home) -> Vec<Fitting> {
    if let Some(pattern) = calls.load_pattern(call) {
        return places_of(&pattern, home.file, home.package)
            .into_iter()
            .map(|places| Fitting { places, is_named: NameTest::of(&pattern, home.file) })
            .collect();
    }
    let Some(first) = call.args.first() else {
        return Vec::new();
    };
    let fitting = |places| vec![Fitting { places, is_named: None }];
    match &*call.name {
        "import" | "require" if !is_literal(first) => {
            fitting(home.with_endings(&as_glob(&calls.text_of(first, 0))))
        }
        name if is_join(name) => {
            let joined = calls.joined(&call.args, 0);
            let is_relative = joined.starts_with('.')
                && joined[1..].contains(|c: char| c.is_ascii_alphanumeric() || c == '_');
            if is_relative { fitting(home.with_endings(&as_glob(&joined))) } else { Vec::new() }
        }
        _ => Vec::new(),
    }
}

/// `join(basePath, "workers", `${name}.js`)`: nobody knows where it starts, so these are
/// files of the one folder in the package with this name.
fn below_unknown_start<'a>(calls: &Calls<'a>, call: &Call<'a>, home: &Home) -> Option<Fitting> {
    if !is_join(&call.name) {
        return None;
    }
    let joined = calls.joined(&call.args, 0);
    let rest = joined.strip_prefix(VARIABLE)?.strip_prefix('/')?;
    let folder = rest.split(VARIABLE).next()?;
    let is_plain = |c: char| c.is_ascii_alphanumeric() || "/_.-".contains(c);
    let last = name_of(folder.strip_suffix('/')?);
    let is_folder = !last.is_empty() && !ORDINARY.contains(&last) && folder.chars().all(is_plain);
    if !is_folder || rest.len() == folder.len() {
        return None;
    }
    let below = join(&escaped_glob(home.package), "**");
    let place = with_ending(format!("{below}/{}", as_glob(rest)));
    Some(Fitting { places: vec![place], is_named: None })
}

impl Home<'_> {
    fn with_endings(&self, glob: &str) -> Vec<Vec<String>> {
        places(glob, self.file, self.package).into_iter().map(with_ending).collect()
    }
}

/// A path in code can leave out the ending, and lead to an `index`.
fn with_ending(place: String) -> Vec<String> {
    let ending = place.rsplit_once('.').map_or("", |(_, ending)| ending);
    match ending.strip_prefix(['c', 'm']).unwrap_or(ending) {
        "ts" | "tsx" => vec![place],
        "js" | "jsx" => {
            let start = &place[..place.len() - ending.len() - 1];
            vec![format!("{start}{ENDING}"), format!("{start}/index{ENDING}")]
        }
        _ => vec![format!("{place}{ENDING}"), format!("{place}/index{ENDING}")],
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
