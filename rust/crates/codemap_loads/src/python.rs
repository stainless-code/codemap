//! `patch("app.tasks.send")` in Python, `"app.tasks:Send"` in a setting: whoever
//! uses such a name imports the module.

use std::sync::LazyLock;

use regex::Regex;

use crate::{Kind, Lines, Load};

/// A text that is nothing but a name with a dot or a colon.
static NAMES: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"["']([A-Za-z_]\w*(?:(?:\.\w+)+(?::\w+(?:\.\w+)*)?|:\w+))["']"#)
        .expect("a valid pattern")
});

pub(crate) fn loads(source: &str) -> Vec<Load> {
    let mut lines = Lines::of(source);
    let names = NAMES.captures_iter(source).filter_map(|text| text.get(1));
    names
        .filter(|name| !is_in_comment(&source[..name.start()]))
        .map(|name| Load {
            kind: Kind::Module,
            name: None,
            target: name.as_str().to_owned(),
            condition: None,
            line: Some(lines.line_of(name.start())),
        })
        .collect()
}

fn is_in_comment(before: &str) -> bool {
    let line = before.rfind('\n').map_or(before, |end| &before[end..]);
    line.trim_ascii_start().starts_with('#')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_whole_text_can_name_a_module() {
        for (source, expected) in [
            ("@patch('app.svc.send')", &["app.svc.send"][..]),
            ("mock.patch(\n    \"app.svc.send\", new=1)", &["app.svc.send"]),
            ("cls = 'app.svc:Service.run'; run('main:app')", &["app.svc:Service.run", "main:app"]),
            ("PLUGINS = ['app.a', \"app.b\"]", &["app.a", "app.b"]),
            ("# patch('app.svc.send')\npatch('app')", &[]),
            ("patch(f'{APP}.send'); 'see app.svc'; 'a/b.py'; '1.2'; 'a.b.'", &[]),
        ] {
            let found: Vec<String> = loads(source).into_iter().map(|load| load.target).collect();
            assert_eq!(found, expected, "{source}");
        }
        assert_eq!(loads("\n\npatch(\n  'a.b')")[0].line, Some(4));
    }
}
