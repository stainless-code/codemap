use std::borrow::Borrow;
use std::cell::RefCell;
use std::hash::Hash;
use std::sync::{Mutex, MutexGuard, PoisonError};

use rustc_hash::FxHashMap;

/// Asks once for each key. `find` may ask for other keys.
pub(crate) struct Memo<K, V>(RefCell<FxHashMap<K, V>>);

impl<K, V> Default for Memo<K, V> {
    fn default() -> Self {
        Self(RefCell::default())
    }
}

impl<K: Hash + Eq, V: Clone> Memo<K, V> {
    pub(crate) fn get<Q>(&self, key: &Q, find: impl FnOnce() -> V) -> V
    where
        K: Borrow<Q>,
        Q: Hash + Eq + ToOwned<Owned = K> + ?Sized,
    {
        if let Some(found) = self.0.borrow().get(key) {
            return found.clone();
        }
        let found = find();
        self.0.borrow_mut().insert(key.to_owned(), found.clone());
        found
    }
}

/// The same for several threads. Two may look for one key at the same time.
pub(crate) struct SharedMemo<K, V>(Mutex<FxHashMap<K, V>>);

impl<K, V> Default for SharedMemo<K, V> {
    fn default() -> Self {
        Self(Mutex::default())
    }
}

impl<K: Hash + Eq, V: Clone> SharedMemo<K, V> {
    pub(crate) fn get<Q>(&self, key: &Q, find: impl FnOnce() -> V) -> V
    where
        K: Borrow<Q>,
        Q: Hash + Eq + ToOwned<Owned = K> + ?Sized,
    {
        if let Some(found) = self.known().get(key) {
            return found.clone();
        }
        let found = find();
        self.known().insert(key.to_owned(), found.clone());
        found
    }

    fn known(&self) -> MutexGuard<'_, FxHashMap<K, V>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}
