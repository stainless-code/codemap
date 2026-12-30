//! Which settings of codemap a change alters.

use codemap_commits::{Location, OldSettings, unusable_config};
use codemap_project::config::{Overrides, UserConfig, find};
use codemap_project::{Config, Refusal};

/// `what` is what the config file of the change could alter.
pub(crate) fn cannot_tell(what: &str) -> String {
    format!(
        "Codemap can't tell whether this change alters {what}, because it doesn't run the config file of the change."
    )
}

/// The settings that count for both sides of a comparison.
#[derive(Debug)]
pub struct SettingsOfChange {
    pub user: UserConfig,
    pub changed: Option<Vec<String>>,
    /// Why nobody can tell what changed.
    pub unknown: Option<String>,
}

impl SettingsOfChange {
    /// `loaded` are the settings that a server already uses. A config of the
    /// change never runs: it is code that nobody has looked at yet.
    pub fn read(
        location: Location,
        commit: &str,
        loaded: Option<UserConfig>,
        warn: &mut dyn FnMut(&str),
    ) -> Result<Self, Refusal> {
        let file = find(location.state_dir, location.config_file)?;
        let head = match file {
            None => Some(UserConfig::default()),
            Some(file) => UserConfig::read_without_running(&file, warn)?,
        };
        let old = OldSettings::read(location, commit, warn).map(|old| old.user);
        let Some(head) = head else {
            let what_counts = if loaded.is_some() {
                "The version that this server has loaded counts."
            } else {
                "The version at the merge base counts."
            };
            return Ok(Self {
                user: match loaded {
                    Some(loaded) => loaded,
                    None => usable(location, commit, old)?,
                },
                changed: None,
                unknown: Some(format!("{} {what_counts}", cannot_tell("a setting"))),
            });
        };
        let compared = old.and_then(|old| {
            let changed = head.changed_since(&old, location.root, location.state_dir)?;
            Ok(changed.into_iter().map(str::to_owned).collect::<Vec<_>>())
        });
        let (changed, unknown) = match compared {
            Ok(changed) => (Some(changed), None),
            Err(reason) => (
                None,
                Some(format!(
                    "Codemap can't tell whether this change alters a setting: {}",
                    unusable_config(commit, &reason)
                )),
            ),
        };
        Ok(Self { user: loaded.unwrap_or(head), changed, unknown })
    }
}

/// The old settings, if a project can be indexed with them.
fn usable(
    location: Location,
    commit: &str,
    old: Result<UserConfig, Refusal>,
) -> Result<UserConfig, Refusal> {
    let Location { root, state_dir, .. } = location;
    old.map(UserConfig::with_auto_index)
        .and_then(|old| {
            Config::resolve(root, state_dir, old.clone(), &Overrides::default(), &mut |_| {})?;
            Ok(old)
        })
        .map_err(|reason| Refusal(format!("codemap changes: {}", unusable_config(commit, &reason))))
}
