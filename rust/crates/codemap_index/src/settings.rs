//! The options `--with-clones` and `--with-churn-lines` stay on until the
//! config changes, so the index remembers them.

use codemap_db::rusqlite::{self, Connection};
use codemap_db::{meta, set_meta};
use codemap_project::Config;
use codemap_project::config::{Clones, Configured};
use serde::{Deserialize, Serialize};

const KEY: &str = "index_settings";
/// Of the token streams, `CLONE_TOKEN_VERSION` in the TypeScript version.
const CLONE_TOKENS: u32 = 3;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Settings {
    configured: Configured,
    loaded_at: i64,
    clones: Clones,
    churn_lines: bool,
}

impl Settings {
    fn of(config: &Config) -> Self {
        Self {
            configured: config.configured.clone(),
            loaded_at: config.loaded_at,
            clones: config.clones.clone(),
            churn_lines: config.churn.lines,
        }
    }
}

/// The config, with the options that an earlier run got.
pub(crate) fn with_stored(db: &Connection, config: &Config) -> Config {
    let mut config = config.clone();
    // An index of another version may lack the table.
    let stored = meta(db, KEY).ok().flatten();
    let stored = stored.and_then(|json| serde_json::from_str::<Settings>(&json).ok());
    let Some(stored) = stored else { return config };
    let has_same_clones = stored.configured.clones == config.configured.clones;
    let has_same_lines = stored.configured.churn_lines == config.configured.churn_lines;
    if config.loaded_at < stored.loaded_at && !(has_same_clones && has_same_lines) {
        config.configured = stored.configured;
        config.loaded_at = stored.loaded_at;
        config.clones = stored.clones;
        config.churn.lines = stored.churn_lines;
        return config;
    }
    if has_same_clones && !config.clones.enabled {
        config.clones = stored.clones;
    }
    config.churn.lines |= has_same_lines && stored.churn_lines;
    config
}

pub(crate) fn store(db: &Connection, config: &Config) -> rusqlite::Result<()> {
    let settings = serde_json::to_string(&Settings::of(config)).expect("plain values");
    set_meta(db, KEY, &settings)?;
    let Clones { enabled, min_tokens, mode } = &config.clones;
    let clones = if *enabled {
        serde_json::json!([enabled, min_tokens, mode, CLONE_TOKENS]).to_string()
    } else {
        "off".to_owned()
    };
    set_meta(db, "clones_settings", &clones)
}
