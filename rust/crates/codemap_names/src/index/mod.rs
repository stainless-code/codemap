mod exports;
mod globals;
mod imports;
mod links;
mod resolve;
mod scopes;
mod symbols;

use rusqlite::Connection;

pub(crate) use self::exports::{Exports, Modules};
use self::globals::Globals;
pub(crate) use self::imports::Imports;
pub(crate) use self::links::Links;
pub(crate) use self::resolve::{Binding, Need, Site, Space};
pub(crate) use self::scopes::{Group, Scopes};
pub(crate) use self::symbols::{Form, Kind, Symbol, Symbols};
use crate::texts::Texts;

/// What the files declare, import and export.
pub(crate) struct Index {
    pub(crate) symbols: Symbols,
    pub(crate) scopes: Scopes,
    pub(crate) imports: Imports,
    pub(crate) exports: Exports,
    pub(crate) links: Links,
    globals: Globals,
}

impl Index {
    pub(crate) fn load(db: &Connection, texts: &mut Texts) -> rusqlite::Result<Self> {
        Ok(Self {
            symbols: Symbols::load(db, texts)?,
            scopes: Scopes::load(db, texts)?,
            imports: Imports::load(db, texts)?,
            exports: Exports::load(db, texts)?,
            links: Links::load(db, texts)?,
            globals: Globals::new(texts),
        })
    }
}
