/// Whether the first line of a file starts it with Python: `#!/usr/bin/env
/// python3`, `#!/usr/bin/python -u`.
pub fn runs_python(first_line: &str) -> bool {
    let Some(command) = first_line.strip_prefix("#!") else { return false };
    let mut words = command.split_ascii_whitespace();
    let program = |word: &str| word.rsplit('/').next().unwrap_or(word).to_owned();
    let mut name = words.next().map_or_else(String::new, program);
    if name == "env" {
        name =
            words.find(|word| !word.starts_with('-') && !word.contains('=')).map_or(name, program);
    }
    let version = name.strip_prefix("python").or_else(|| name.strip_prefix("pypy"));
    version.is_some_and(|version| version.bytes().all(|byte| byte.is_ascii_digit() || byte == b'.'))
}
