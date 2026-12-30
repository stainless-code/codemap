//! Where a shell script starts a program. The places are byte offsets.

use std::sync::LazyLock;

use codemap_text::js;
use regress::Regex;
use rustc_hash::FxHashSet;

use crate::json::is_line_break;
use crate::pattern::pattern;

static COMMAND: LazyLock<Regex> = LazyLock::new(|| {
    let runs_the_next_word = r"!|RUN|CMD|ENTRYPOINT|npx|bunx|pnpx|npm|pnpm|yarn|bun|node|deno|exec|x|dlx|sudo|time|env|cross-env|cross-env-shell|dotenv|nodemon|xargs|nohup|nice|watch|command|eval|timeout[ \t]+\S+|then|do|else|if|while|until";
    let option = r"-\S+";
    let variable = r#"\w+=(?:"[^"]*"|'[^']*'|[^\s;&|(`]*)"#;
    let quoted_command = r#"(?<=[\s(\[,])(?<!\b(?:echo|printf)\s(?:-\S+\s)?)["']"#;
    pattern(
        &format!(
            r#"(?:^|[\n;&|(`]|{quoted_command}|\s--(?=\s)|\bexec(?=\s))[ \t@\[]*((?:(?:{runs_the_next_word}|{option}|{variable})[ \t]+)*[^\s;&|()"'`]+)"#
        ),
        "",
    )
});

pub(super) fn command_places(script: &str) -> FxHashSet<usize> {
    let script = without_line_continuations(&without_comments(script));
    let mut places = FxHashSet::default();
    for found in COMMAND.find_iter(&script) {
        let Some(words) = found.group(1) else {
            continue;
        };
        let mut start = words.start;
        for word in script[words].split(js::is_space) {
            if !word.is_empty() && !word.starts_with('-') && !word.contains('=') {
                places.insert(start);
            }
            start += word.len();
            start += script[start..].chars().next().map_or(0, char::len_utf8);
        }
    }
    places
}

/// The scripts of a workflow or a compose file.
pub(super) fn command_places_in_yaml(text: &str) -> FxHashSet<usize> {
    let mut places = FxHashSet::default();
    let mut lines = text.split('\n').peekable();
    let mut start = 0;
    while let Some(line) = lines.next() {
        let line_start = start;
        start += line.len() + 1;
        let Some((column, value)) = script_in(line) else {
            continue;
        };
        let script_start = line_start + line.len() - value.len();
        let is_block = value[js::spaces(value)..].starts_with(['|', '>']);
        let mut script = if is_block { " ".repeat(value.len()) } else { value.to_owned() };
        while let Some(line) = lines.next_if(|line| is_deeper(line, column)) {
            script.push('\n');
            script.push_str(line);
            start += line.len() + 1;
        }
        places.extend(command_places(&script).into_iter().map(|place| script_start + place));
    }
    places
}

/// The column and the value of `run:`, `command:` or `entrypoint:`.
fn script_in(line: &str) -> Option<(usize, &str)> {
    let without_spaces = |text: &'_ str| text.len() - text.trim_start_matches(' ').len();
    let mut column = without_spaces(line);
    if let Some(rest) = line[column..].strip_prefix("- ") {
        column += 2 + without_spaces(rest);
    }
    let keys = ["run:", "command:", "entrypoint:"];
    let value = keys.iter().find_map(|key| line[column..].strip_prefix(key))?;
    (!value.contains(is_line_break)).then_some((column, value))
}

fn is_deeper(line: &str, column: usize) -> bool {
    let spaces = &line[..js::spaces(line)];
    spaces.len() == line.len() || spaces.chars().count() > column
}

/// Every offset stays what it was: a blank is as long as what it replaces.
pub(super) fn without_comments(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut before = '\n';
    let mut is_comment = false;
    for c in text.chars() {
        if is_line_break(c) {
            is_comment = false;
        } else if c == '#' && (matches!(before, ' ' | '\t') || is_line_break(before)) {
            is_comment = true;
        }
        if is_comment {
            out.extend(std::iter::repeat_n(' ', c.len_utf8()));
        } else {
            out.push(c);
        }
        before = c;
    }
    out
}

fn without_line_continuations(text: &str) -> String {
    text.replace("\\\r\n", "   ").replace("\\\n", "  ")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(script: &str, places: &FxHashSet<usize>) -> Vec<String> {
        let mut places: Vec<_> = places.iter().copied().collect();
        places.sort_unstable();
        let word = |place: usize| script[place..].split_whitespace().next().unwrap().to_owned();
        places.into_iter().map(word).collect()
    }

    #[test]
    fn a_command_can_stand_behind_others() {
        for (script, commands) in [
            ("eslint . && tsc", vec!["eslint", "tsc"]),
            ("CI=1 cross-env A=b vitest run", vec!["cross-env", "vitest"]),
            ("echo \"eslint\" # tsc", vec!["echo"]),
            ("sh -c 'tsc -b'", vec!["sh", "tsc"]),
            ("é; npx \\\n  tsup", vec!["é;", "npx", "tsup"]),
        ] {
            assert_eq!(words(script, &command_places(script)), commands, "{script}");
        }
    }

    #[test]
    fn a_workflow_has_scripts_in_blocks() {
        let yaml =
            "ä: 1\nsteps:\n  - run: |\n      tsc\n      eslint .\n  - name: vite\n    run: tsup\n";
        assert_eq!(words(yaml, &command_places_in_yaml(yaml)), ["tsc", "eslint", "tsup"]);
    }
}
