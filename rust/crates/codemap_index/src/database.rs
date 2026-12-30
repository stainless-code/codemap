use codemap_db::{Kind, NotAnIndex, find_foreign, find_link, is_damage, is_damaged};
use codemap_project::{Config, Refusal, state};

use crate::bases::remove_damaged_bases;
use crate::session::{Copying, Session};
use crate::{Line, Problem};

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
    if foreign.kind == Kind::Unreadable && is_own_place(config) {
        return Err(Refusal(codemap_db::DAMAGED.to_owned()).into());
    }
    let way_out = if !is_own_place(config) {
        "The setting `databasePath` in the codemap config leads there. Choose another path."
    } else if foreign.kind == Kind::Link {
        "Remove the link. To keep the index in another place, use the setting `databasePath`."
    } else {
        "Move it to another place, or choose another folder with `--state-dir`."
    };
    Err(Refusal(format!("codemap: {foreign} {way_out}")).into())
}

/// Where only codemap puts a file. What can't be read there was an index.
fn is_own_place(config: &Config) -> bool {
    config.database == config.state_dir.join(state::DATABASE)
}

/// Whether a run may put a new index in the place of the one with this error.
pub(crate) fn can_replace(config: &Config, error: &codemap_db::rusqlite::Error) -> bool {
    is_own_place(config) && is_damage(error)
}

const MADE_ANEW: &str = "The index was damaged, so codemap makes a new one.";

/// For a run that has the lock, before it opens the index.
pub(crate) fn prepare_database(config: &Config, session: &mut Session) -> Result<(), Problem> {
    match find_foreign(&config.database)? {
        None => Ok(()),
        Some(NotAnIndex { kind: Kind::Unreadable, .. }) if is_own_place(config) => {
            replace(config, MADE_ANEW, &mut |line| session.say(line))
        }
        Some(foreign) => refuse(config, &foreign),
    }
}

/// Damage shows only where somebody reads. So a run that meets it on the way
/// begins once more, with an index that has only what people saved.
pub(crate) fn with_repair<T>(
    config: &Config,
    session: &mut Session,
    mut run: impl FnMut(&mut Session) -> Result<T, Problem>,
) -> Result<T, Problem> {
    match run(session) {
        Err(Problem::Database(error)) if is_damage(&error) => {
            if session.copying == Copying::Done {
                session.note("The copy is damaged, so codemap makes a new index.");
            } else if is_own_place(config) {
                replace(config, MADE_ANEW, &mut |line| session.say(line))?;
            } else {
                return Err(stays(config).into());
            }
            session.copying = Copying::GivenUp;
            run(session)
        }
        result => result,
    }
}

/// After an answer that has met damage, see [`codemap_db::has_met_damage`]. The
/// index may be another one than that of the project, so this looks first.
pub fn replace_if_damaged(config: &Config, report: &mut dyn FnMut(Line)) -> Result<(), Problem> {
    // Nothing is lost with these, so nobody has to hear of it.
    remove_damaged_bases(&config.state_dir);
    if !is_damaged(&config.database) {
        return Ok(());
    }
    if !is_own_place(config) {
        return Err(stays(config).into());
    }
    if !config.auto_index {
        return Ok(());
    }
    let mut session = Session::start(config, false, report)?;
    // Another run may have done it.
    if is_damaged(&config.database) {
        let what = "The damaged index is gone. The next question makes a new one.";
        replace(config, what, &mut |line| session.say(line))?;
    }
    Ok(())
}

fn stays(config: &Config) -> Refusal {
    Refusal(format!(
        "codemap: {} is damaged. The setting `databasePath` in the codemap config leads there, so codemap doesn't replace it. Delete the file, or choose another path.",
        config.database.display()
    ))
}

fn replace(config: &Config, what: &str, say: &mut dyn FnMut(Line)) -> Result<(), Problem> {
    let lost = codemap_db::replace_damaged(&config.database)?;
    let loss = match lost.join(", ") {
        none if none.is_empty() => String::new(),
        lost => format!(" What was saved in {lost} can't be read any more."),
    };
    say(Line::Note(format!("{what}{loss}")));
    Ok(())
}
