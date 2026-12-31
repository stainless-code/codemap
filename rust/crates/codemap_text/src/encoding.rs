/// The text of a file. See [`to_utf8`].
pub fn text_of(mut bytes: Vec<u8>) -> String {
    to_utf8(&mut bytes);
    String::from_utf8(bytes)
        .unwrap_or_else(|error| String::from_utf8_lossy(error.as_bytes()).into_owned())
}

/// A file that isn't in UTF-8 may say its encoding in its first two lines, as Python
/// wants it: `# -*- coding: latin-1 -*-`. Any other one stays as it is.
pub fn to_utf8(bytes: &mut Vec<u8>) {
    if let Some(encoding) = one_byte_encoding(bytes)
        && std::str::from_utf8(bytes).is_err()
    {
        let text: String = bytes.iter().map(|&byte| encoding.char(byte)).collect();
        *bytes = text.into_bytes();
    }
}

/// Those with one byte for each character that people still use.
#[derive(Clone, Copy)]
enum OneByte {
    Latin1,
    Latin9,
    Windows,
}

fn one_byte_encoding(bytes: &[u8]) -> Option<OneByte> {
    let lines = bytes.split(|&byte| byte == b'\n').take(2);
    let mut comments = lines.map(<[u8]>::trim_ascii_start).filter(|line| line.starts_with(b"#"));
    let name = comments.find_map(|comment| {
        let comment = String::from_utf8_lossy(comment);
        let (_, after) = comment.split_once("coding")?;
        let after = after.strip_prefix([':', '='])?.trim_ascii_start();
        let end = after.find(|c: char| !c.is_ascii_alphanumeric() && !matches!(c, '-' | '_' | '.'));
        Some(after[..end.unwrap_or(after.len())].to_ascii_lowercase().replace('_', "-"))
    })?;
    match &*name {
        "latin-1" | "latin1" | "iso-8859-1" | "iso8859-1" | "l1" => Some(OneByte::Latin1),
        "latin-9" | "latin9" | "iso-8859-15" | "iso8859-15" => Some(OneByte::Latin9),
        "cp1252" | "windows-1252" | "1252" => Some(OneByte::Windows),
        _ => None,
    }
}

impl OneByte {
    fn char(self, byte: u8) -> char {
        /// From 0x80 to 0x9f. Five of them mean nothing.
        const WINDOWS: [char; 32] = [
            '€', '\u{81}', '‚', 'ƒ', '„', '…', '†', '‡', 'ˆ', '‰', 'Š', '‹', 'Œ', '\u{8d}', 'Ž',
            '\u{8f}', '\u{90}', '‘', '’', '“', '”', '•', '–', '—', '˜', '™', 'š', '›', 'œ',
            '\u{9d}', 'ž', 'Ÿ',
        ];
        match (self, byte) {
            (Self::Windows, 0x80..=0x9f) => WINDOWS[usize::from(byte - 0x80)],
            (Self::Latin9, 0xa4) => '€',
            (Self::Latin9, 0xa6) => 'Š',
            (Self::Latin9, 0xa8) => 'š',
            (Self::Latin9, 0xb4) => 'Ž',
            (Self::Latin9, 0xb8) => 'ž',
            (Self::Latin9, 0xbc) => 'Œ',
            (Self::Latin9, 0xbd) => 'œ',
            (Self::Latin9, 0xbe) => 'Ÿ',
            _ => char::from(byte),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::text_of;

    #[test]
    fn a_file_says_its_encoding() {
        for (start, byte, expected) in [
            ("# -*- coding: latin-1 -*-", 0xe9, 'é'),
            ("#!/usr/bin/python\n# vim: set fileencoding=iso_8859_15 :", 0xa4, '€'),
            ("# coding: cp1252", 0x80, '€'),
            ("# coding: utf-8", 0xe9, '\u{fffd}'),
            ("", 0xe9, '\u{fffd}'),
            // Too late.
            ("\n\n# coding: latin-1", 0xe9, '\u{fffd}'),
        ] {
            let bytes = [start.as_bytes(), b"\n", &[byte]].concat();
            assert_eq!(text_of(bytes), format!("{start}\n{expected}"), "{start}");
        }
        assert_eq!(text_of("# coding: latin-1\nä".into()), "# coding: latin-1\nä");
    }
}
