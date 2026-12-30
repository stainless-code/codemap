use std::sync::LazyLock;

use regex::{Captures, Regex};
use serde_json::Value;

use crate::frontmatter::text_of;
use crate::params::Values;
use crate::recipe::{Action, Recipe};

impl Recipe {
    /// The actions with the values of this run in their commands. Wrong values
    /// leave the commands as they are.
    pub fn actions_for(&self, given: &Values) -> Vec<Action> {
        let mut actions = self.actions.clone().unwrap_or_default();
        if let Ok(resolved) = self.resolve(given, None) {
            let values = resolved.by_name(self.params());
            for action in &mut actions {
                if let Some(Value::String(command)) = action.get_mut("command") {
                    *command = filled(command, &values);
                }
            }
        }
        actions
    }
}

/// `{{name}}` is the value of a parameter, or nothing. `{{row.name}}` is a
/// column of the answer, which the reader fills in.
fn filled(template: &str, values: &Values) -> String {
    static PLACE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}").expect("a valid pattern"));
    let command = PLACE.replace_all(template, |place: &Captures| {
        values.get(&place[1]).map(text_of).unwrap_or_default()
    });
    without_empty_params(&command)
}

/// `--params a=1,b=` loses the `b=`.
fn without_empty_params(command: &str) -> String {
    static SPACES: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\s{2,}").expect("a valid pattern"));
    static PARAMS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(--params\s+)(\S.*?)(?:\s+--|$)").expect("a valid pattern"));
    let Some(found) = PARAMS.captures(command) else {
        return command.to_owned();
    };
    let (option, pairs) = (&found[1], found.get(2).expect("it isn't optional"));
    let start = found.get(1).expect("it isn't optional").start();
    let kept: Vec<&str> = pairs
        .as_str()
        .split(',')
        .filter(|pair| pair.split_once('=').is_some_and(|(_, value)| !value.is_empty()))
        .collect();
    let (before, behind) = (&command[..start], &command[pairs.end()..]);
    if kept.is_empty() {
        return SPACES.replace_all(&format!("{before}{behind}"), " ").into_owned();
    }
    format!("{before}{option}{}{behind}", kept.join(","))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fills_in_what_was_given() {
        let values = serde_json::json!({ "old": "a", "limit": 5 });
        let fill = |template| filled(template, values.as_object().unwrap());
        assert_eq!(fill("codemap show {{row.name}} {{old}}"), "codemap show {{row.name}} a");
        assert_eq!(
            fill("apply x --params old={{old}},new={{new}},n={{limit}} --yes"),
            "apply x --params old=a,n=5 --yes"
        );
        assert_eq!(fill("apply x --params new={{new}} --yes"), "apply x --yes");
    }
}
