//! Names in the markup of a component, which aren't always written as in its
//! script: `<my-shop>` is `MyShop`, `v-focus` is `vFocus`, and `:total` stands
//! for `:total="total"`.

use codemap_js::{Lines, has_script_parts, is_html_name};
use codemap_text::js;
use serde_json::Value;

use super::{Rename, Site};
use crate::rows::Row;
use crate::sources::Sources;

/// The row with the names as they stand in the file. Nothing if the new name
/// can't be written there.
pub(crate) fn correct(row: Row, rename: &Rename, sources: &Sources) -> Option<Row> {
    let (before, after) = {
        let site = Site::of(&row)?;
        if !has_script_parts(site.file) {
            return Some(row);
        }
        let Some(text) = sources.text(site.file) else { return Some(row) };
        let Some(patterns) = patterns(&text, &site, rename) else { return Some(row) };
        patterns?
    };
    let mut row = row;
    row.insert("before_pattern".to_owned(), Value::String(before));
    row.insert("after_pattern".to_owned(), Value::String(after));
    Some(row)
}

type Patterns = (String, String);

/// `None` where the name stands as in a script, `Some(None)` where the new one
/// has no such spelling.
#[expect(clippy::option_option, reason = "both mean something else, see above")]
fn patterns(text: &str, site: &Site, rename: &Rename) -> Option<Option<Patterns>> {
    let Rename { old_name, new_name, .. } = rename;
    let at = Lines::of(text).offset(text, site.line, site.column)? as usize;
    let (before, rest) = text.split_at(at);
    let is_in_name = |c: char| c.is_alphanumeric() || matches!(c, '-' | '_' | '$');
    let written = &rest[..rest.find(|c| !is_in_name(c)).unwrap_or(rest.len())];
    let is_shorthand = site.after.contains(": ");
    let is_attribute = before
        .strip_suffix([':', '.'])
        .is_some_and(|before| before.ends_with(js::is_space) || before.ends_with("v-bind"));
    if is_shorthand && is_attribute {
        return Some(Some((written.to_owned(), format!("{written}=\"{new_name}\""))));
    }
    // `<Form.Item>` is written like code.
    let is_tag = before.ends_with(['<', '/']) && !rest[written.len()..].starts_with('.');
    let is_directive = written.starts_with("v-");
    if written == old_name || !is_tag && !is_directive {
        return None;
    }
    let new = with_hyphens(new_name);
    let new = if is_directive {
        new.starts_with("v-").then_some(new)
    } else {
        // `<dialog>` would be the element, not the component `Dialog`.
        Some(if is_html_name(&new) { new_name.clone() } else { new })
    };
    Some(new.map(|new| (written.to_owned(), new)))
}

/// `my-shop` for `MyShop`
fn with_hyphens(name: &str) -> String {
    let mut out = String::with_capacity(name.len() + 2);
    for character in name.chars() {
        if character.is_uppercase() && !out.is_empty() {
            out.push('-');
        }
        out.extend(character.to_lowercase());
    }
    out
}
