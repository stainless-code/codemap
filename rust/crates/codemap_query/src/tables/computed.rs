//! `import_module(f"plugins.{name}")`: which modules a name can mean that Python
//! puts together when it runs.

/// As a pattern for `GLOB`, for paths that begin with `/` and have no ending.
/// Nothing if the expression has no fixed name, because it can mean any module.
pub(super) fn pattern(expression: &str, file: &str) -> Option<String> {
    let name = with_stars(expression)?;
    let is_plain = |c: char| c.is_alphanumeric() || matches!(c, '_' | '.' | '*');
    if !name.chars().all(is_plain) {
        return None;
    }
    let path = name.trim_start_matches('.');
    let dots = name.len() - path.len();
    let path = path.replace('.', "/");
    if dots > 0 {
        // From the package of the file.
        let folder = file.rsplitn(dots + 1, '/').nth(dots).unwrap_or_default();
        let slash = if folder.is_empty() { "" } else { "/" };
        return path.contains('*').then(|| format!("{slash}{folder}/{path}"));
    }
    (path.contains('*') && path.contains(char::is_alphanumeric)).then(|| {
        let start = if path.starts_with('*') { "" } else { "*/" };
        format!("{start}{path}")
    })
}

/// The text of the expression, with `*` for each part that isn't fixed.
fn with_stars(expression: &str) -> Option<String> {
    let mut name = String::new();
    let mut rest = expression.trim_ascii();
    let mut is_first = true;
    while !rest.is_empty() {
        if !is_first {
            rest = rest.strip_prefix('+')?.trim_ascii_start();
        }
        let part = if let Some((text, after)) = literal(rest) {
            rest = after;
            text
        } else {
            let (value, after) = rest.split_at(rest.find('+').unwrap_or(rest.len()));
            rest = after;
            placeholder(value.trim_ascii()).to_owned()
        };
        // `__package__ + ".a"`, where the dot is there already.
        name.push_str(if name == "." { part.trim_start_matches('.') } else { &part });
        is_first = false;
    }
    Some(name)
}

/// The package of the file, or something that nobody knows.
fn placeholder(expression: &str) -> &'static str {
    if matches!(expression, "__package__" | "__name__") { "." } else { "*" }
}

/// `f"a.{b}"`, `"a.%s" % b` and `"a.{}".format(b)`, and what follows.
fn literal(text: &str) -> Option<(String, &str)> {
    let start = text.find(['"', '\''])?;
    let prefix = &text[..start];
    if !matches!(prefix, "" | "f" | "F" | "r" | "u") {
        return None;
    }
    let quote = text[start..].chars().next()?;
    let (inside, after) = text[start + 1..].split_once(quote)?;
    let after = after.trim_ascii_start();
    if after.starts_with('%') {
        // Its values go on to the end.
        let mut parts = inside.split("%s");
        let first = parts.next()?.to_owned();
        return Some((parts.fold(first, |name, part| name + "*" + part), ""));
    }
    let is_filled = prefix.eq_ignore_ascii_case("f") || after.starts_with(".format(");
    if !is_filled {
        return Some((inside.to_owned(), after));
    }
    let mut name = String::new();
    let mut rest = inside;
    while let Some((before, more)) = rest.split_once('{') {
        let (value, more) = more.split_once('}')?;
        name.push_str(before);
        let value = placeholder(value);
        rest = if value == "." { more.trim_start_matches('.') } else { more };
        name.push_str(value);
    }
    name.push_str(rest);
    Some((name, if after.starts_with('.') { "" } else { after }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_that_is_put_together_fits_some_modules() {
        let cases = [
            (r#""%s.formats" % (location % loc)"#, Some("*/formats")),
            (r#"f"{app}.management.commands.{name}""#, Some("*/management/commands/*")),
            (r#"f"plugins.{name}""#, Some("*/plugins/*")),
            (r#""plugins." + name"#, Some("*/plugins/*")),
            (r#"base + ".urls""#, Some("*/urls")),
            ("'{}.models'.format(app)", Some("*/models")),
            (r#"f".{name}""#, Some("/shop/web/*")),
            (r#"f"..{name}""#, Some("/shop/*")),
            (r#"f"{__name__}.{name}""#, Some("/shop/web/*")),
            (r#"__package__ + ".parts." + name"#, Some("/shop/web/parts/*")),
            // Any module, or nobody knows.
            (r#""%s.%s" % (app, name)"#, None),
            ("name", None),
            ("settings.ENGINE", None),
            (r#"f"{a}.{b}""#, None),
            (r#"names["a"]"#, None),
            (r#"".".join(parts)"#, None),
            (r#""plugins.fixed""#, None),
        ];
        for (expression, expected) in cases {
            let found = pattern(expression, "shop/web/__init__.py");
            assert_eq!(found.as_deref(), expected, "{expression}");
        }
        assert_eq!(pattern(r#"f".{name}""#, "main.py").as_deref(), Some("/*"));
    }
}
