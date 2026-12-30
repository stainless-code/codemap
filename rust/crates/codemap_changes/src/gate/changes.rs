//! What a change does to the gates and to the settings that decide what they
//! count.

use codemap_text::js;
use schemars::JsonSchema;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
#[serde(untagged)]
pub enum GateChanges {
    /// Why nobody can tell.
    Unread {
        unread: String,
    },
    Read {
        gates: Vec<GateChange>,
        settings: Vec<String>,
    },
}

#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
pub struct GateChange {
    pub name: String,
    pub change: Change,
    /// Only for a changed gate.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings: Option<Vec<SettingChange>>,
    /// The new version, tried on the code of this change. It doesn't count yet.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after_merge: Option<Trial>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, JsonSchema, Serialize)]
#[schemars(rename = "GateChangeKind")]
#[serde(rename_all = "lowercase")]
pub enum Change {
    Added,
    Changed,
    Removed,
}

/// Without `from` and `to` for a text or SQL: the diff shows these better.
/// `null` is a setting that isn't there.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, JsonSchema, Serialize)]
#[schemars(rename = "GateSettingChange")]
pub struct SettingChange {
    pub setting: String,
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub from: Option<Value>,
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub to: Option<Value>,
}

fn present<'de, D: Deserializer<'de>>(value: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(value).map(Some)
}

#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
#[schemars(rename = "GateTrial")]
#[serde(untagged)]
pub enum Trial {
    Broken {
        error: String,
    },
    Counted {
        count: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        counted: Option<String>,
        max: u64,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        warnings: Vec<String>,
    },
}

impl GateChanges {
    /// Whether a merge would change what counts.
    pub(crate) fn has_any(&self) -> bool {
        match self {
            Self::Unread { .. } => false,
            Self::Read { gates, settings } => !(gates.is_empty() && settings.is_empty()),
        }
    }

    pub fn describe(&self) -> Vec<String> {
        let (gates, settings) = match self {
            Self::Unread { unread } => return vec![unread.clone()],
            Self::Read { gates, settings } => (gates, settings),
        };
        let mut lines: Vec<String> =
            gates.iter().map(|gate| gate.describe(!settings.is_empty())).collect();
        if !settings.is_empty() {
            lines.push(format!(
                "This change alters {} in the config. The new version counts after the merge.",
                settings.join(", ")
            ));
        }
        lines
    }
}

impl GateChange {
    fn describe(&self, has_old_settings: bool) -> String {
        let Self { name, change, settings, after_merge } = self;
        let what = match change {
            Change::Removed => {
                return format!(
                    "Gate \"{name}\" removed in this change. It counts until the merge."
                );
            }
            Change::Added => " added".to_owned(),
            Change::Changed => {
                let settings: Vec<String> =
                    settings.iter().flatten().map(SettingChange::describe).collect();
                format!(": {}", settings.join(", "))
            }
        };
        let trial = after_merge.as_ref().map_or_else(
            || "It counts after the merge.".to_owned(),
            |trial| trial.describe(has_old_settings),
        );
        format!("Gate \"{name}\"{what} in this change. {trial}")
    }
}

impl SettingChange {
    fn describe(&self) -> String {
        let show = |value: &Option<Value>| match value {
            Some(Value::String(text)) => text.clone(),
            Some(value) => js::stringify(value),
            None => "null".to_owned(),
        };
        let (from, to) = (show(&self.from), show(&self.to));
        match &*self.setting {
            "sql" => "SQL changed".to_owned(),
            "message" => "message changed".to_owned(),
            "recipe_file" => "recipe file changed".to_owned(),
            "max" => format!("limit {from} → {to}"),
            setting => format!("{setting} {from} → {to}"),
        }
    }
}

impl Trial {
    fn describe(&self, has_old_settings: bool) -> String {
        let how = if has_old_settings { " (tried with the old settings)" } else { "" };
        match self {
            Self::Broken { error } => format!("It can't run{how}: {error}"),
            Self::Counted { count, counted, max, warnings } => {
                let counted = counted.clone().unwrap_or_else(|| format!("{count} found"));
                let mut text = format!("It counts after the merge{how}: {counted}, limit {max}.");
                for warning in warnings {
                    text.extend([" ", warning]);
                }
                text
            }
        }
    }
}
