//! What a look depended on, for a file. Most paths begin like the one before, so only the
//! rest is written: 2.9 MB for 47,000 paths instead of 5.

use std::path::PathBuf;

use crate::state::{Place, Remembered, State};

const HAS_OWN: u8 = 1;
const HAS_TARGET: u8 = 2;
const HAS_NAMES: u8 = 4;
const IS_FOLDER: u8 = 8;
const LEADS_TO_FOLDER: u8 = 16;

impl Remembered {
    /// Nothing if a path isn't text.
    pub fn to_bytes(&self) -> Option<Vec<u8>> {
        let mut bytes = vec![u8::from(self.has_left_out)];
        let mut last = "";
        for (path, place) in &self.places {
            let path = path.to_str()?;
            let same = last.bytes().zip(path.bytes()).take_while(|(a, b)| a == b).count();
            let same = path.floor_char_boundary(same);
            for length in [same, path.len() - same] {
                bytes.extend(u32::try_from(length).ok()?.to_le_bytes());
            }
            bytes.extend(&path.as_bytes()[same..]);
            last = path;

            let is_folder = |state: Option<State>| state.is_some_and(|state| state.is_folder);
            let flags = [
                (HAS_OWN, place.own.is_some()),
                (HAS_TARGET, place.target.is_some()),
                (HAS_NAMES, place.has_names),
                (IS_FOLDER, is_folder(place.own)),
                (LEADS_TO_FOLDER, is_folder(place.target)),
            ];
            bytes.push(flags.into_iter().filter(|(_, is_so)| *is_so).map(|(flag, _)| flag).sum());
            for state in [place.own, place.target].into_iter().flatten() {
                state.numbers()?.into_iter().for_each(|number| bytes.extend(number.to_le_bytes()));
            }
        }
        Some(bytes)
    }

    /// Nothing if it isn't complete.
    pub fn from_bytes(bytes: &[u8]) -> Option<Self> {
        let mut rest = Rest(bytes);
        let has_left_out = rest.byte()? == 1;
        let mut places = Vec::new();
        let mut path = String::new();
        while !rest.0.is_empty() {
            let [same, more] = [rest.length()?, rest.length()?];
            if !path.is_char_boundary(same) {
                return None;
            }
            path.truncate(same);
            path.push_str(str::from_utf8(rest.take(more)?).ok()?);
            let flags = rest.byte()?;
            let mut state = |is_there: u8, is_folder: u8| {
                if flags & is_there == 0 {
                    return Some(None);
                }
                State::from_numbers(|| rest.number(), flags & is_folder != 0).map(Some)
            };
            let place = Place {
                own: state(HAS_OWN, IS_FOLDER)?,
                target: state(HAS_TARGET, LEADS_TO_FOLDER)?,
                has_names: flags & HAS_NAMES != 0,
            };
            places.push((PathBuf::from(&path).into_boxed_path(), place));
        }
        Some(Self { places, has_left_out })
    }
}

struct Rest<'a>(&'a [u8]);

impl<'a> Rest<'a> {
    fn take(&mut self, count: usize) -> Option<&'a [u8]> {
        let (taken, rest) = self.0.split_at_checked(count)?;
        self.0 = rest;
        Some(taken)
    }

    fn byte(&mut self) -> Option<u8> {
        self.take(1).map(|byte| byte[0])
    }

    fn length(&mut self) -> Option<usize> {
        let bytes = self.take(4)?.try_into().ok()?;
        usize::try_from(u32::from_le_bytes(bytes)).ok()
    }

    fn number(&mut self) -> Option<i64> {
        self.take(8)?.try_into().ok().map(i64::from_le_bytes)
    }
}

#[cfg(test)]
#[cfg(unix)]
mod tests {
    use std::fs;
    use std::thread;
    use std::time::Duration;

    use crate::{Clock, Remembered, exists, noting, read_dir, symlink_metadata};

    #[test]
    fn a_text_is_complete_or_nothing() {
        let folder = tempfile::tempdir().unwrap();
        let at = |path: &str| folder.path().join(path);
        fs::create_dir_all(at("a/ä")).unwrap();
        for file in ["a/ä/one", "a/ä/other", "a/ö"] {
            fs::write(at(file), file).unwrap();
        }
        std::os::unix::fs::symlink(at("a/ö"), at("a/link")).unwrap();
        thread::sleep(Duration::from_millis(50));
        let clock = Clock::read(&at("clock")).unwrap();
        let ((), notes) = noting(|| {
            for path in ["a/ä/one", "a/ä/other", "a/ö", "a/link", "none"] {
                drop(symlink_metadata(&at(path)));
                exists(&at(path));
            }
            read_dir(&at("a/ä")).unwrap();
            exists(&at("a"));
        });
        let remembered = Remembered::of(notes, clock).unwrap();
        let bytes = remembered.to_bytes().unwrap();
        let again = Remembered::from_bytes(&bytes).unwrap();
        assert_eq!(again.places, remembered.places);
        assert!(again.is_same());
        let whole: Vec<usize> = (0..bytes.len())
            .filter(|&end| {
                let part = Remembered::from_bytes(&bytes[..end]);
                part.is_some_and(|part| part.places != remembered.places[..part.len()])
            })
            .collect();
        assert!(whole.is_empty(), "{whole:?}");
    }
}
