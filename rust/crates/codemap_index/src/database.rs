use codemap_db::{NotAnIndex, find_foreign, find_link};
use codemap_project::{Config, Refusal, state};

use crate::Problem;

/// Refuses to work with a file that isn't an index, and says what leads there.
/// [`codemap_db::open`] refuses it too, but doesn't know the config.
pub fn check_database(config: &Config) -> Result<(), Problem> {
    find_foreign(&config.database)?.map_or(Ok(()), |foreign| refuse(config, &foreign))
}

/// The part of [`check_database`] that counts for reading too: SQLite writes
/// beside the file that a link leads to.
pub(crate) fn check_link(config: &Config) -> Result<(), Problem> {
    find_link(&config.database).map_or(Ok(()), |link| refuse(config, &link))
}

fn refuse(config: &Config, foreign: &NotAnIndex) -> Result<(), Problem> {
    let way_out = if config.database != config.state_dir.join(state::DATABASE) {
        "The setting `databasePath` in the codemap config leads there. Choose another path."
    } else if foreign.is_link {
        "Remove the link. To keep the index in another place, use the setting `databasePath`."
    } else {
        "Move it to another place, or choose another folder with `--state-dir`."
    };
    Err(Refusal(format!("codemap: {foreign} {way_out}")).into())
}
