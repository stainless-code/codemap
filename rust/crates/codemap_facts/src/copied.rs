use std::fmt::Write;

use codemap_text::CloneTokens;

/// Collects the tokens of a file for the index. See [`CloneTokens`].
#[derive(Debug, Default)]
pub struct TokenList {
    count: u32,
    tokens: String,
    lines: String,
}

impl TokenList {
    /// `token` holds nothing that JSON would have to escape.
    pub fn add(&mut self, token: &str, line: u32) {
        let before = if self.count == 0 { '[' } else { ',' };
        write!(self.tokens, "{before}\"{token}\"").expect("a string takes everything");
        write!(self.lines, "{before}{line}").expect("a string takes everything");
        self.count += 1;
    }

    pub fn finish(mut self) -> CloneTokens {
        for list in [&mut self.tokens, &mut self.lines] {
            list.push_str(if self.count == 0 { "[]" } else { "]" });
        }
        CloneTokens { count: self.count, tokens: self.tokens, lines: self.lines }
    }
}
