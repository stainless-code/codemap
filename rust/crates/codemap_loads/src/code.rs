//! Code that has the path of what it loads: a worker, a child process, a page
//! that is read, a mock.

use std::sync::LazyLock;

use regex::Regex;

use crate::strings::{Quoted, strings_in};
use crate::{Kind, Lines, Load};

const CODE: [&str; 11] =
    ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "vue", "svelte", "astro"];
const STARTERS: [&str; 6] =
    ["child_process", "node:child_process", "execa", "cross-spawn", "tinyexec", "zx"];
/// No name in the file system has them, or none that somebody writes as a text.
const IN_NO_PATH: [char; 9] = ['*', '?', '<', '>', '|', '"', '\'', '`', '\\'];
const LONGEST_PATH: usize = 260;

/// One of these stands before each text that counts.
static NAMES: LazyLock<Regex> =
    LazyLock::new(|| regex(r"Worker|fork|URL|dirname|createRequire|\bresolve|[mM]ock"));
static LOADS: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r"(?:\bnew\s+(?:Shared)?Worker|\bfork|\bserviceWorker\s*\.\s*register|\brequire\s*\.\s*resolve|\bmeta\s*\.\s*resolve|\bcreateRequire\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))\s*\(\s*$",
    )
});
static URL: LazyLock<Regex> = LazyLock::new(|| regex(r"\bnew\s+URL\(\s*$"));
static OWN_URL: LazyLock<Regex> = LazyLock::new(|| regex(r"^\s*,\s*import\.meta\.url\b"));
static BELOW_FOLDER: LazyLock<Regex> =
    LazyLock::new(|| regex(r"(?:\b__dirname|\bimport\.meta\.dirname)\s*[,+]\s*$"));
static FOLDER_IN_TEXT: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^\$\{(?:__dirname|import\.meta\.dirname)\}/"));
static MOCKED: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r"\b(?:vi|vitest|jest)\s*\.\s*(?:mock|doMock|unstable_mockModule|createMockFromModule|genMockFromModule)\s*(?:<(?:[^()]|\([^()]*\))*>)?\(\s*(?:import\(\s*)?$",
    )
});

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a valid pattern")
}

pub fn is_code(path: &str) -> bool {
    path.rsplit_once('.').is_some_and(|(_, ending)| CODE.contains(&ending))
}

/// Whether a file with an import of `source` can start another program.
pub fn starts_programs(source: &str) -> bool {
    STARTERS.contains(&source)
}

pub(crate) fn loads(source: &str, starts_programs: bool) -> Vec<Load> {
    let mut names = NAMES.find_iter(source).map(|name| name.start()).peekable();
    if names.peek().is_none() && !starts_programs {
        return Vec::new();
    }
    let mut lines = Lines::of(source);
    let mut loads = Vec::new();
    // The last one before the text.
    let mut name = None;
    for text in strings_in(source) {
        while let Some(at) = names.next_if(|at| *at < text.start + text.text.len()) {
            name = Some(at);
        }
        let is_near = name.is_some_and(|at| at + Quoted::BEFORE >= text.start);
        let found = if is_near { load_in(source, &text) } else { None };
        let mut add = |kind, target: &str| {
            loads.push(Load {
                kind,
                name: None,
                target: target.to_owned(),
                condition: None,
                line: Some(lines.line_of(text.start)),
            });
        };
        match found {
            Some((_, target)) if target.contains("${") => {}
            Some((kind, target)) => add(kind, target),
            None if starts_programs => {
                let words = text.text.split_ascii_whitespace().filter(|word| may_be_path(word));
                words.for_each(|word| add(Kind::Word, word));
            }
            None => {}
        }
    }
    loads
}

fn load_in<'a>(source: &str, found: &Quoted<'a>) -> Option<(Kind, &'a str)> {
    let text = found.text;
    if let Some(folder) = FOLDER_IN_TEXT.find(text) {
        return Some((Kind::Path, &text[folder.end()..]));
    }
    if text.is_empty() || text.contains("${") {
        return None;
    }
    let before = found.before(source);
    // All of the patterns end with one of these.
    match before.trim_ascii_end().as_bytes().last()? {
        b',' | b'+' => {
            let is_below = BELOW_FOLDER.is_match(before);
            is_below.then(|| (Kind::Path, text.trim_start_matches('/')))
        }
        b'(' if MOCKED.is_match(before) => Some((Kind::Mock, text)),
        b'(' if URL.is_match(before) => {
            let after = &source[found.start + text.len() + 2..];
            OWN_URL.is_match(after).then_some((Kind::Path, text))
        }
        b'(' if text.starts_with('.') && LOADS.is_match(before) => Some((Kind::ProgramPath, text)),
        _ => None,
    }
}

fn may_be_path(word: &str) -> bool {
    word.contains('/')
        && word.len() <= LONGEST_PATH
        && !word.starts_with("//")
        && !word.contains("://")
        && !word.contains("${")
        && !word.contains(IN_NO_PATH)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(source: &str, starts_programs: bool) -> Vec<String> {
        let loads = loads(source, starts_programs).into_iter();
        loads.map(|load| format!("{} {}", load.kind.as_str(), load.target)).collect()
    }

    #[test]
    fn code_has_the_path_of_what_it_loads() {
        for (source, expected) in [
            ("new Worker(new URL('./a.ts', import.meta.url))", &["path ./a.ts"][..]),
            ("new Worker('./a.js')", &["program-path ./a.js"]),
            ("fork(\n  './a.js', ['b'])", &["program-path ./a.js"]),
            ("path.join(__dirname, 'pages', 'a.html')", &["path pages"]),
            ("readFileSync(__dirname + '/a.html')", &["path a.html"]),
            ("read(`${import.meta.dirname}/a.html`)", &["path a.html"]),
            ("read(`${__dirname}/${name}.html`)", &[]),
            ("require.resolve('./a')", &["program-path ./a"]),
            ("createRequire(import.meta.url)('./a')", &["program-path ./a"]),
            ("vi.mock(import('./a'), () => ({}))", &["mock ./a"]),
            ("jest.mock<typeof import('./b')>('./a')", &["mock ./a"]),
            ("new URL('./a', base); fork('a'); other('./a')", &[]),
            ("// new Worker('./a.js')\nnew Worker('./b.js')", &["program-path ./b.js"]),
        ] {
            assert_eq!(found(source, false), expected, "{source}");
        }
        assert_eq!(found("a.mockReturnValue('./a')", false), [""; 0]);
    }

    #[test]
    fn code_that_starts_programs_can_mean_any_path() {
        let source =
            "execa(`node bin/cli.js --a=1 https://a.b/c src/*.ts a/${b}.js`, { cwd: 'a' })";
        assert_eq!(found(source, true), ["word bin/cli.js"]);
        assert_eq!(found(source, false), [""; 0]);
    }

    #[test]
    fn a_load_has_its_line() {
        let loads = loads("a;\n\nfork('./a.js');\nfork('./b.js');", false);
        assert_eq!(loads.iter().map(|load| load.line).collect::<Vec<_>>(), [Some(3), Some(4)]);
    }
}
