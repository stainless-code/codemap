//! The options `--with-clones` and `--with-churn-lines` stay on until the
//! config changes, so the index remembers them.

use std::hash::{BuildHasher, Hasher, RandomState};

use codemap_db::rusqlite::{self, Connection};
use codemap_db::{meta, set_meta};
use codemap_project::Config;
use codemap_project::config::{Clones, Configured};
use serde::{Deserialize, Serialize};

const KEY: &str = "index_settings";
const CLONES_KEY: &str = "clones_settings";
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

/// Whether the config says something else than when the index was made.
pub(crate) fn are_configured_anew(db: &Connection, config: &Config) -> rusqlite::Result<bool> {
    let stored = meta(db, KEY)?.and_then(|json| serde_json::from_str::<Settings>(&json).ok());
    Ok(stored.is_none_or(|stored| stored.configured != config.configured))
}

pub(crate) fn have_clones_changed(db: &Connection, config: &Config) -> rusqlite::Result<bool> {
    let stored = meta(db, CLONES_KEY)?;
    Ok(stored.map_or(config.clones.enabled, |stored| stored != clones_value(config)))
}

pub(crate) fn store(db: &Connection, config: &Config) -> rusqlite::Result<()> {
    let settings = serde_json::to_string(&Settings::of(config)).expect("plain values");
    set_meta(db, KEY, &settings)?;
    set_meta(db, "run", &any_number())?;
    set_meta(db, "clones_enabled", if config.clones.enabled { "1" } else { "0" })?;
    set_meta(db, CLONES_KEY, &clones_value(config))
}

/// Each run gives the index another one, so that nobody takes one state of it for
/// another.
fn any_number() -> String {
    let number = || RandomState::new().build_hasher().finish();
    format!("{:016x}{:016x}", number(), number())
}

/// They were chosen for another project.
pub(crate) fn forget(db: &Connection) -> rusqlite::Result<()> {
    db.execute("DELETE FROM meta WHERE key = ?", [KEY]).map(drop)
}

/// What the rows about copied code were made with.
fn clones_value(config: &Config) -> String {
    let Clones { enabled, min_tokens, mode } = &config.clones;
    if *enabled {
        serde_json::json!([enabled, min_tokens, mode, CLONE_TOKENS]).to_string()
    } else {
        "off".to_owned()
    }
}
