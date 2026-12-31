//! Types of Go as they are written: `map[string][]*store.Item`. The linking reads them
//! too, because only it knows what a name in them means.

/// Behind the bracket that closes the one at the start.
pub fn end_of_brackets(text: &str) -> usize {
    let mut depth = 0_usize;
    for (at, sign) in text.char_indices() {
        match sign {
            '(' | '[' | '{' => depth += 1,
            ')' | ']' | '}' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return at + 1;
                }
            }
            _ => {}
        }
    }
    text.len()
}

pub fn end_of_name(text: &str) -> usize {
    text.find(|c: char| !(c.is_alphanumeric() || c == '_')).unwrap_or(text.len())
}

/// Where the type at the start of a text ends. In `Store.pool`, only `Store` is one, but
/// `store.Item` is one if `store` is a package.
pub fn end_of_type(text: &str, is_package: &dyn Fn(&str) -> bool) -> usize {
    let below = |start: usize| start + end_of_type(&text[start..], is_package);
    for sign in ["*", "...", "<-chan ", "chan<- ", "chan "] {
        if text.starts_with(sign) {
            return below(sign.len());
        }
    }
    if text.starts_with('(') {
        return end_of_brackets(text);
    }
    if text.starts_with('[') {
        return below(end_of_brackets(text));
    }
    if text.starts_with("map[") {
        return below("map".len() + end_of_brackets(&text["map".len()..]));
    }
    if text.starts_with("func(") {
        let end = "func".len() + end_of_brackets(&text["func".len()..]);
        return if text[end..].starts_with(' ') { below(end + 1) } else { end };
    }
    for word in ["struct", "interface"] {
        let rest = text.strip_prefix(word).map(str::trim_ascii_start);
        if let Some(rest) = rest.filter(|rest| rest.starts_with('{')) {
            return text.len() - rest.len() + end_of_brackets(rest);
        }
    }
    let mut end = end_of_name(text);
    if text[end..].starts_with('.') && is_package(&text[..end]) {
        end += 1 + end_of_name(&text[end + 1..]);
    }
    // `Set[string]`, but not the `[]` that takes an element.
    if text[end..].starts_with('[') && !text[end..].starts_with("[]") {
        end += end_of_brackets(&text[end..]);
    }
    end
}

/// `store.Item` of `*store.Item[string]`. Nothing for a type without a name.
pub fn named(text: &str) -> Option<&str> {
    let mut text = text.trim_ascii();
    loop {
        let inner = text
            .strip_prefix('*')
            .or_else(|| text.strip_prefix('(').and_then(|inner| inner.strip_suffix(')')));
        let Some(inner) = inner else { break };
        text = inner.trim_ascii();
    }
    let end = text.find('[').unwrap_or(text.len());
    let name = &text[..end];
    let is_name = !name.is_empty()
        && !matches!(name, "map" | "chan" | "func" | "struct" | "interface")
        && name.chars().all(|c| c.is_alphanumeric() || matches!(c, '_' | '.'));
    is_name.then_some(name)
}

/// The type of what stands in a list, a map or a channel.
pub fn element_of(text: &str) -> Option<&str> {
    let text = text.trim_start_matches(['*', ' ']);
    if text.starts_with('[') {
        return Some(&text[end_of_brackets(text)..]);
    }
    if let Some(rest) = text.strip_prefix("map") {
        return rest.starts_with('[').then(|| &rest[end_of_brackets(rest)..]);
    }
    ["<-chan ", "chan<- ", "chan "].iter().find_map(|sign| text.strip_prefix(sign))
}

/// The first variable of a `range`: the key of a map, or what a channel gives.
pub fn key_of(text: &str) -> Option<&str> {
    let text = text.trim_start_matches(['*', ' ']);
    if let Some(rest) = text.strip_prefix("map[") {
        return Some(&rest[..end_of_brackets(&text["map".len()..]) - 2]);
    }
    if text.starts_with('[') { None } else { element_of(text) }
}

/// The type of a field in `struct { in, out Event; *Store }`, and whether it has no name
/// of its own.
pub fn field_of<'a>(text: &'a str, name: &str) -> Option<(&'a str, bool)> {
    let text = text.trim_start_matches(['*', ' ']).strip_prefix("struct")?.trim_ascii();
    let fields = text.strip_prefix('{')?.strip_suffix('}')?;
    split_at(fields, ';').into_iter().find_map(|field| {
        let parts = split_at(without_tag(field), ',');
        let (last, before) = parts.split_last()?;
        let end = end_of_name(last);
        if end == last.len() || last[end..].starts_with('.') || last.starts_with('*') {
            let own = named(last)?.rsplit('.').next();
            return (own == Some(name)).then_some((*last, true));
        }
        let is_it = before.contains(&name) || &last[..end] == name;
        is_it.then(|| (last[end..].trim_ascii(), false))
    })
}

/// `a int` of a field ``a int `json:"a"` ``. In a struct inside of it, others can have some.
fn without_tag(field: &str) -> &str {
    let mut depth = 0_usize;
    let tag = field.find(|sign| {
        match sign {
            '(' | '[' | '{' => depth += 1,
            ')' | ']' | '}' => depth = depth.saturating_sub(1),
            _ => {}
        }
        depth == 0 && matches!(sign, '`' | '"')
    });
    field[..tag.unwrap_or(field.len())].trim_ascii()
}

/// What a `func(int) (string, error)` gives.
pub fn results_of(text: &str) -> Option<&str> {
    let rest = text.trim_start_matches(['*', ' ']).strip_prefix("func")?;
    let rest = rest.starts_with('(').then(|| rest[end_of_brackets(rest)..].trim_ascii_start())?;
    (!rest.is_empty()).then_some(rest)
}

/// One of `(*Store, error)`, `(conn net.Conn, err error)` or `*Store`.
pub fn result(text: &str, place: usize) -> Option<&str> {
    let text = text.trim_ascii();
    let is_list = text.starts_with('(') && end_of_brackets(text) == text.len();
    if !is_list {
        return (place == 0).then_some(text);
    }
    types_in(&text[1..text.len() - 1]).get(place).copied()
}

/// The type of each one in `a, b int, rest ...string`, or in `int, error`.
pub fn types_in(list: &str) -> Vec<&str> {
    // Where the type starts, behind a name.
    let behind_name = |part: &str| -> Option<usize> {
        let end = end_of_name(part);
        let is_word = matches!(&part[..end], "chan" | "func" | "map" | "struct" | "interface");
        (end > 0 && !is_word && part[end..].starts_with(' ')).then_some(end + 1)
    };
    let mut parts = split(list);
    if parts.iter().any(|part| behind_name(part).is_some()) {
        // In `a, b int`, both are an `int`.
        let mut last = "";
        for part in parts.iter_mut().rev() {
            if let Some(start) = behind_name(part) {
                last = part[start..].trim_ascii();
            }
            *part = last;
        }
    }
    parts
}

/// Whether a `type Set[K comparable] struct` is made with other types.
pub fn has_parameters(signature: &str) -> bool {
    let name = signature.strip_prefix("type ").unwrap_or(signature);
    let rest = &name[end_of_name(name)..];
    // `type List []Item` has a space there.
    rest.starts_with('[')
}

/// At the commas that aren't in brackets.
fn split(text: &str) -> Vec<&str> {
    split_at(text, ',')
}

fn split_at(text: &str, mark: char) -> Vec<&str> {
    let (mut depth, mut start) = (0_usize, 0);
    let mut parts = Vec::new();
    for (at, sign) in text.char_indices() {
        match sign {
            '(' | '[' | '{' => depth += 1,
            ')' | ']' | '}' => depth = depth.saturating_sub(1),
            sign if sign == mark && depth == 0 => {
                parts.push(text[start..at].trim_ascii());
                start = at + 1;
            }
            _ => {}
        }
    }
    let last = text[start..].trim_ascii();
    if !last.is_empty() {
        parts.push(last);
    }
    parts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_type_ends_where_the_way_goes_on() {
        let end = |text| end_of_type(text, &|name| name == "http");
        for (text, typ) in [
            ("*Store.pool", "*Store"),
            ("*http.Client.Transport", "*http.Client"),
            ("[]*Item[]", "[]*Item"),
            ("map[string][]Item{}", "map[string][]Item"),
            ("Set[string].all", "Set[string]"),
            ("func(a, b int) (*Item, error)()", "func(a, b int) (*Item, error)"),
            ("func()()", "func()"),
            ("chan struct{}[]", "chan struct{}"),
            ("struct{ a int }.a", "struct{ a int }"),
        ] {
            assert_eq!(&text[..end(text)], typ, "{text}");
        }
    }

    #[test]
    fn a_type_can_have_a_name() {
        assert_eq!(named("*store.Item[string]"), Some("store.Item"));
        assert_eq!(named("(*Item)"), Some("Item"));
        for text in ["[]Item", "map[a]b", "func()", "struct{}", "chan int", ""] {
            assert_eq!(named(text), None, "{text}");
        }
    }

    #[test]
    fn lists_and_maps_have_elements() {
        assert_eq!(element_of("[]*Item"), Some("*Item"));
        assert_eq!(element_of("[3]Item"), Some("Item"));
        assert_eq!(element_of("map[[2]int][]Item"), Some("[]Item"));
        assert_eq!(element_of("<-chan Item"), Some("Item"));
        assert_eq!(element_of("Item"), None);
        assert_eq!(key_of("map[store.Key]int"), Some("store.Key"));
        assert_eq!(key_of("chan Item"), Some("Item"));
        assert_eq!(key_of("[]Item"), None);
    }

    #[test]
    fn a_struct_without_a_name_has_fields() {
        let text = "struct { in, out Event; want map[string]int `a:\"b\"`; *store.Item; run func(a, b int); in2 struct { deep Event `a` } `b` }";
        for (name, expected) in [
            ("out", Some(("Event", false))),
            ("want", Some(("map[string]int", false))),
            ("Item", Some(("*store.Item", true))),
            ("run", Some(("func(a, b int)", false))),
            ("in2", Some(("struct { deep Event `a` }", false))),
            ("b", None),
        ] {
            assert_eq!(field_of(text, name), expected, "{name}");
        }
    }

    #[test]
    fn a_function_can_give_several_values() {
        assert_eq!(results_of("func(func() int) (*Item, error)"), Some("(*Item, error)"));
        assert_eq!(results_of("func(a int)"), None);
        for (text, place, expected) in [
            ("*Item", 0, Some("*Item")),
            ("*Item", 1, None),
            ("(*Item, error)", 1, Some("error")),
            ("(conn net.Conn, err error)", 0, Some("net.Conn")),
            ("(a, b map[string]int, err error)", 0, Some("map[string]int")),
            ("(func(a, b int) string, error)", 1, Some("error")),
            ("(chan int, error)", 0, Some("chan int")),
            ("(func() (a int))", 0, Some("func() (a int)")),
        ] {
            assert_eq!(result(text, place), expected, "{text}");
        }
    }
}
