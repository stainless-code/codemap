//! Lists of imports. Files with the same imports look copied, but nobody can put
//! them into one place, so they are searched on their own.

use std::ops::Range;

use codemap_text::count;

use crate::code::{END, is_marker};

/// What a token does in the tree.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Opens,
    Ends,
    /// `f:source` and the like, which open nothing.
    Marker,
}

/// The parts of a file with `import`, `export … from` and `require` at its top
/// level. Neighbours are one part.
pub(crate) fn lists(texts: &[&str], tokens: &[u32]) -> Vec<Range<u32>> {
    let kinds: Vec<Kind> = texts
        .iter()
        .map(|&text| match text {
            END => Kind::Ends,
            _ if is_marker(text) => Kind::Marker,
            _ => Kind::Opens,
        })
        .collect();
    let mut lists: Vec<Range<u32>> = Vec::new();
    let mut at = 0;
    while at < tokens.len() {
        let end = at + length_of_node(&kinds, &tokens[at..]);
        let statement = Statement { texts, kinds: &kinds, tokens: &tokens[at..end] };
        if statement.is_import() {
            let (start, end) = (count(at), count(end));
            match lists.last_mut().filter(|list| list.end == start) {
                Some(list) => list.end = end,
                None => lists.push(start..end),
            }
        }
        at = end;
    }
    lists
}

/// From the token that opens a node to the one that ends it.
fn length_of_node(kinds: &[Kind], tokens: &[u32]) -> usize {
    let mut depth = 0_u32;
    for (index, &token) in tokens.iter().enumerate() {
        match kinds[token as usize] {
            Kind::Opens => depth += 1,
            Kind::Ends => depth = depth.saturating_sub(1),
            Kind::Marker => {}
        }
        if depth == 0 {
            return index + 1;
        }
    }
    tokens.len()
}

struct Statement<'a> {
    texts: &'a [&'a str],
    kinds: &'a [Kind],
    tokens: &'a [u32],
}

impl<'a> Statement<'a> {
    fn text(&self, index: usize) -> &'a str {
        self.tokens.get(index).map_or("", |&token| self.texts[token as usize])
    }

    fn is_import(&self) -> bool {
        match self.text(0) {
            "import" | "ts:import-equals" => true,
            // For its effect. `require("a").b()` does more than that.
            "call" => self.text(2) == "id:require",
            text if text.starts_with("import:") || text.starts_with("export:*") => true,
            "export" | "export:type" => self.fields().any(|(field, _)| field == "f:source"),
            text if text.starts_with("var:") => {
                let names = self.fields().filter(|(field, _)| *field == "f:id").count();
                let values = self.fields().filter(|(field, _)| *field == "f:init");
                names == values.filter(|(_, at)| self.is_required(at + 1)).count()
            }
            _ => false,
        }
    }

    /// The fields of the statement itself, and where they are.
    fn fields(&self) -> impl Iterator<Item = (&'a str, usize)> {
        let mut depth = 0_u32;
        self.tokens.iter().enumerate().filter_map(move |(index, &token)| {
            match self.kinds[token as usize] {
                Kind::Opens => depth += 1,
                Kind::Ends => depth -= 1,
                Kind::Marker if depth == 1 => return Some((self.texts[token as usize], index)),
                Kind::Marker => {}
            }
            None
        })
    }

    /// `require("a")`, also in `require("a").b` and `require("a")(b)`.
    fn is_required(&self, from: usize) -> bool {
        let leads_on = |text: &str| {
            matches!(text, "f:object" | "f:callee")
                || text.starts_with("member")
                || text.starts_with("call")
        };
        let mut texts = self.tokens[from..].iter().map(|&token| self.texts[token as usize]);
        texts.find(|text| !leads_on(text)) == Some("id:require")
    }
}
