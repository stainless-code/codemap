//! The code in Vue, Svelte, Astro and MDX files, at the place where it stands in
//! the file. Everything else becomes spaces.

mod html;
mod markup;
mod mdx;

use codemap_text::js;

use crate::parse::Lang;
use html::Scripts;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PartKind {
    Astro,
    Mdx,
    Svelte,
    Vue,
}

pub(crate) struct ScriptCode {
    pub code: String,
    pub lang: Lang,
}

/// Code that belongs at `start`, in bytes of the file.
struct Part {
    start: usize,
    text: String,
}

impl PartKind {
    pub(crate) fn of(path: &str) -> Option<Self> {
        let ending = path.rsplit('.').next()?;
        [("astro", Self::Astro), ("mdx", Self::Mdx), ("svelte", Self::Svelte), ("vue", Self::Vue)]
            .into_iter()
            .find_map(|(name, kind)| ending.eq_ignore_ascii_case(name).then_some(kind))
    }

    pub(crate) fn code(self, source: &str) -> ScriptCode {
        match self {
            Self::Astro => {
                ScriptCode { code: keep_places(source, &html::astro_parts(source)), lang: Lang::Ts }
            }
            Self::Mdx => {
                ScriptCode { code: keep_places(source, &mdx::parts(source)), lang: Lang::Jsx }
            }
            Self::Svelte | Self::Vue => {
                let Scripts { mut parts, lang } = html::top_level_scripts(source);
                if self == Self::Svelte {
                    parts.extend(markup::imports(source));
                    parts.sort_by_key(|part| part.start);
                }
                ScriptCode { code: keep_places(source, &parts), lang }
            }
        }
    }
}

/// Lines and columns stay the same, and a `;` ends each part.
fn keep_places(source: &str, parts: &[Part]) -> String {
    let mut code = String::with_capacity(source.len() + 1);
    let mut at = 0;
    for Part { start, text } in parts {
        blank(source.get(at..*start).unwrap_or_default(), &mut code);
        code.push_str(text);
        at = at.max(*start);
        at += same_length(&source[at..], text);
        let next = source[at..].chars().next();
        if next != Some('\n') {
            code.push(';');
            // The rest of a character that is two wide.
            code.extend(next.filter(|next| next.len_utf16() == 2).map(|_| ' '));
            at += next.map_or(0, char::len_utf8);
        }
    }
    code
}

/// Columns count UTF-16 units, so a wide character needs two spaces.
fn blank(text: &str, out: &mut String) {
    for c in text.chars() {
        out.push_str(match (c, c.len_utf16()) {
            ('\n', _) => "\n",
            (_, 1) => " ",
            _ => "  ",
        });
    }
}

/// The bytes at the start of `source` that are as long as `text` in JavaScript.
fn same_length(source: &str, text: &str) -> usize {
    if source.starts_with(text) {
        return text.len();
    }
    let mut left = js::utf16_len(text);
    source
        .char_indices()
        .find(|(_, c)| {
            let is_end = left == 0;
            left = left.saturating_sub(codemap_text::count(c.len_utf16()));
            is_end
        })
        .map_or(source.len(), |(at, _)| at)
}
