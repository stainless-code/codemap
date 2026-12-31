//! What the compiler makes of JSX. The code names it nowhere, so an import can look
//! as if nothing needs it.

use std::sync::LazyLock;

use codemap_modules::Jsx;
use regex::Regex;

const REACT: &str = "React";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Way {
    /// Calls of a function that the file has to import.
    Classic,
    /// The compiler brings the import itself.
    Automatic,
    /// It stays JSX, for a build that decides.
    Kept,
    /// Nobody says anything. The build decides, and it may need the import.
    Unsaid,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Calls {
    pub(crate) way: Way,
    /// `React.createElement`
    pub(crate) factory: String,
    pub(crate) fragment: String,
    /// The package of the automatic import, if somebody names it.
    pub(crate) source: Option<String>,
}

impl Calls {
    /// Comments such as `@jsx h` go before the tsconfig.
    pub(crate) fn of(comments: &str, options: &Jsx) -> Self {
        static PRAGMA: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"@(jsxRuntime|jsxImportSource|jsxFrag|jsx)\s+([\w$.@/-]+)")
                .expect("a valid pattern")
        });
        let pragma = |name: &str| {
            let mut all = PRAGMA.captures_iter(comments);
            all.find(|found| &found[1] == name).map(|found| found[2].to_owned())
        };
        let (runtime, factory, source) =
            (pragma("jsxRuntime"), pragma("jsx"), pragma("jsxImportSource"));
        let way = if runtime.as_deref() == Some("automatic") || source.is_some() {
            Way::Automatic
        } else if runtime.is_some() || factory.is_some() {
            Way::Classic
        } else {
            match options.mode.as_deref() {
                Some("react-jsx" | "react-jsxdev") => Way::Automatic,
                Some("preserve") => Way::Kept,
                None => Way::Unsaid,
                Some(_) => Way::Classic,
            }
        };
        let namespace = options.namespace.as_deref().unwrap_or(REACT);
        let of_namespace = |name: &str| format!("{namespace}.{name}");
        Self {
            way,
            factory: factory
                .or_else(|| options.factory.clone())
                .unwrap_or_else(|| of_namespace("createElement")),
            fragment: pragma("jsxFrag")
                .or_else(|| options.fragment.clone())
                .unwrap_or_else(|| of_namespace("Fragment")),
            source: source.or_else(|| options.import_source.clone()),
        }
    }

    /// `React`, for each of the two.
    pub(crate) fn first_names(&self) -> [&str; 2] {
        [&self.factory, &self.fragment].map(|name| name.split('.').next().unwrap_or(name))
    }

    /// Whether the same JSX does the same in both files. A build may bring the
    /// automatic import where the tsconfig keeps JSX.
    pub(crate) fn is_like(&self, other: &Self) -> bool {
        let is_plain = |calls: &Self| calls.source.is_none() && calls.first_names()[0] == REACT;
        match (self.way, other.way) {
            (Way::Automatic, Way::Automatic) => self.source() == other.source(),
            (Way::Automatic, Way::Kept | Way::Unsaid)
            | (Way::Kept | Way::Unsaid, Way::Automatic) => is_plain(self) && is_plain(other),
            (Way::Automatic, _) | (_, Way::Automatic) => false,
            _ => self.factory == other.factory && self.fragment == other.fragment,
        }
    }

    fn source(&self) -> &str {
        self.source.as_deref().unwrap_or("react")
    }

    pub(crate) fn target(&self) -> &str {
        if self.way == Way::Automatic { self.source() } else { &self.factory }
    }
}
