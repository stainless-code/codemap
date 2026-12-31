//! Lines that name a function of Go for somebody who doesn't call it in Go: C, the host of
//! a WebAssembly module, assembly, the linker, and whoever loads a plugin.

use std::sync::LazyLock;

use codemap_project::{Config, Refusal};
use codemap_text::has_go_ending;
use regex::Regex;

use crate::{LineCounter, read_texts};

/// `line` is the one that names it.
#[derive(Debug, PartialEq, Eq)]
pub struct GoMark {
    pub what: Marked,
    pub named_in: String,
    pub line: u32,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Marked {
    /// A function of the same file.
    InFile(String),
    /// A function in the folder of the file.
    InFolder(String),
    /// `example.com/shop/store` and a function of it.
    InPackage(String, String),
    /// What `Lookup` asks a plugin for.
    InPlugin(String),
    /// The file belongs to a `package main`, so nobody can import what it has.
    PackageMain,
}

/// With the function below, which can have another name than the one for outside.
static EXPORTED: LazyLock<Regex> = LazyLock::new(|| {
    pattern(
        r"(?m)^//(?:export|go:wasmexport|go:cgo_export_\w+)[ \t]+(\w+)[^\n]*(?:\n//[^\n]*)*(?:\nfunc\s+(?:\([^)\n]*\)\s*)?(\w+))?",
    )
});
static LINKED: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"(?m)^//go:linkname[ \t]+(\w+)(?:[ \t]+(\S+))?"));
static LOOKED_UP: LazyLock<Regex> = LazyLock::new(|| pattern(r#"\.Lookup\(\s*["`](\w+)["`]\s*\)"#));
static PACKAGE: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?m)^package[ \t]+(\w+)"));
/// `CALL ·add(SB)`, `JMP example·com∕shop∕store·add<ABIInternal>(SB)`. A name with `<>`
/// is only for its own file and none of Go.
static IN_ASSEMBLY: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"([\w.%~∕·-]*)·(\w+)(?:<ABI\w*>)?(?:\+\w+)?\(SB\)"));

fn pattern(text: &str) -> Regex {
    Regex::new(text).expect("a valid pattern")
}

/// All of them, in the order of the files.
pub fn find_go_marks(config: &Config, given: Option<&[String]>) -> Result<Vec<GoMark>, Refusal> {
    let is_read = |path: &str| {
        let ending = path.rsplit_once('.').map_or("", |(_, ending)| ending);
        has_go_ending(path) || matches!(ending, "s" | "h")
    };
    read_texts(config, given, is_read, marks_in)
}

fn marks_in(text: &str, path: &str) -> Vec<GoMark> {
    let mut found = if has_go_ending(path) { in_go(text, path) } else { in_assembly(text) };
    found.sort_by_key(|(at, _)| *at);
    let mut lines = LineCounter { text, line: 1, start: 0 };
    let marks = found.into_iter();
    marks.map(|(at, what)| GoMark { what, named_in: path.to_owned(), line: lines.at(at) }).collect()
}

fn in_go(text: &str, path: &str) -> Vec<(usize, Marked)> {
    let mut found = Vec::new();
    for mark in EXPORTED.captures_iter(text) {
        let name = mark.get(2).unwrap_or_else(|| mark.get(1).expect("it has a name"));
        found.push((mark.get_match().start(), Marked::InFile(name.as_str().to_owned())));
    }
    for mark in LINKED.captures_iter(text) {
        let at = mark.get_match().start();
        found.push((at, Marked::InFile(mark[1].to_owned())));
        found.extend(mark.get(2).and_then(|full| in_package(full.as_str())).map(|it| (at, it)));
    }
    if text.contains("\"plugin\"") {
        let names = LOOKED_UP.captures_iter(text);
        found.extend(
            names.map(|name| (name.get_match().start(), Marked::InPlugin(name[1].to_owned()))),
        );
    }
    if !path.ends_with("_test.go")
        && let Some(package) = PACKAGE.captures(text)
        && &package[1] == "main"
    {
        found.push((package.get_match().start(), Marked::PackageMain));
    }
    found
}

fn in_assembly(text: &str) -> Vec<(usize, Marked)> {
    let mut found = Vec::new();
    let mut start = 0;
    for line in text.split_inclusive('\n') {
        let code = line.split("//").next().unwrap_or(line);
        for name in IN_ASSEMBLY.captures_iter(code) {
            let at = start + name.get_match().start();
            found.push(if name[1].is_empty() {
                (at, Marked::InFolder(name[2].to_owned()))
            } else {
                let package = name[1].replace('∕', "/").replace('·', ".");
                (at, Marked::InPackage(package, name[2].to_owned()))
            });
        }
        start += line.len();
    }
    found
}

/// `gopkg.in/yaml%2ev3.(*Node).add` is `add` in `gopkg.in/yaml.v3`.
fn in_package(full: &str) -> Option<Marked> {
    let last = full.rfind('/').map_or(0, |slash| slash + 1);
    let end = last + full[last..].find('.')?;
    let name = full[end + 1..].rsplit('.').next()?;
    Some(Marked::InPackage(full[..end].replace("%2e", "."), name.to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn marks(text: &str, path: &str) -> Vec<(u32, Marked)> {
        marks_in(text, path).into_iter().map(|mark| (mark.line, mark.what)).collect()
    }

    #[test]
    fn a_mark_belongs_to_the_function_below() {
        let text = "package a\r\n\r\n//go:wasmexport add_all\r\n// more\r\nfunc (t *T) addAll() {}\r\n//export alone\r\n\r\nfunc other() {}\r\n";
        let in_file = |name: &str| Marked::InFile(name.to_owned());
        assert_eq!(marks(text, "a.go"), [(3, in_file("addAll")), (6, in_file("alone"))]);
        assert_eq!(marks("// see //export f\n", "a.go"), []);
    }

    #[test]
    fn a_full_name_has_a_package() {
        let in_package =
            |path: &str, name: &str| Some(Marked::InPackage(path.to_owned(), name.to_owned()));
        assert_eq!(super::in_package("runtime.nanotime"), in_package("runtime", "nanotime"));
        assert_eq!(super::in_package("a.b/yaml%2ev3.(*T).m"), in_package("a.b/yaml.v3", "m"));
        assert_eq!(super::in_package("main"), None);
    }

    #[test]
    fn assembly_names_functions_with_a_dot_in_the_middle() {
        let text = "MOVQ $·add(SB), AX // ·no(SB)\nCALL own<>(SB)\nB a·b∕c·f<ABIInternal>(SB)\n";
        let expected = [
            (1, Marked::InFolder("add".to_owned())),
            (3, Marked::InPackage("a.b/c".to_owned(), "f".to_owned())),
        ];
        assert_eq!(marks(text, "a.s"), expected);
    }
}
