//! New names that are a word of the language in some places: `for (async of a)`
//! is a syntax error, and `readonly[]` is another type.

use codemap_js::oxc::ast::{AstKind, AstType};
use codemap_js::oxc::ast_visit::Visit;
use codemap_js::{Allocator, Source};

use super::Site;
use crate::sources::Sources;

/// Those that are a word everywhere are refused before.
const WORDS_IN_PLACES: [&str; 26] = [
    "abstract",
    "accessor",
    "as",
    "asserts",
    "async",
    "constructor",
    "declare",
    "defer",
    "from",
    "get",
    "global",
    "infer",
    "intrinsic",
    "is",
    "keyof",
    "module",
    "namespace",
    "of",
    "out",
    "override",
    "readonly",
    "satisfies",
    "set",
    "type",
    "unique",
    "using",
];

/// The first place where the new name would be such a word. Only the parser
/// knows, so it reads each file with the edits in it.
pub(crate) fn find_word<'a>(
    sources: &Sources,
    new_name: &str,
    sites: &[&Site<'a>],
) -> Option<Site<'a>> {
    if !WORDS_IN_PLACES.contains(&new_name) {
        return None;
    }
    let is_changed = |sites: &[&Site]| {
        let tree = sources.tree(sites[0].file)?;
        let text = with_edits(&tree, sites)?;
        let arena = Allocator::default();
        let edited = Source::read_with_components(&arena, sites[0].file, &text)?;
        Some(edited.has_errors || shape(&edited) != shape(&tree))
    };
    let mut sites = sites.to_vec();
    sites.sort_by_key(|site| (site.file, site.line, site.column));
    let of_files = sites.chunk_by(|a, b| a.file == b.file);
    of_files.filter(|sites| is_changed(sites) == Some(true)).find_map(|sites| {
        // One edit alone is enough, except where a name stands twice.
        let one = sites.iter().find(|site| is_changed(&[**site]) == Some(true));
        one.or_else(|| sites.first()).map(|site| **site)
    })
}

/// Nothing if the file isn't what the index knows. Then nobody edits it.
fn with_edits(tree: &Source, sites: &[&Site]) -> Option<String> {
    let mut text = String::with_capacity(tree.text.len());
    let mut rest = 0;
    for site in sites {
        let start = tree.lines.offset(tree.text, site.line, site.column)? as usize;
        let after = tree.text[start..].strip_prefix(site.before)?;
        text.push_str(tree.text.get(rest..start)?);
        text.push_str(site.after);
        rest = tree.text.len() - after.len();
    }
    text.push_str(&tree.text[rest..]);
    Some(text)
}

/// What the code is made of, without names.
fn shape(source: &Source) -> Vec<AstType> {
    struct Shape(Vec<AstType>);
    impl<'a> Visit<'a> for Shape {
        fn enter_node(&mut self, kind: AstKind<'a>) {
            self.0.push(kind.ty());
        }
    }
    let mut shape = Shape(Vec::new());
    source.walk(|program| shape.visit_program(program));
    shape.0
}
