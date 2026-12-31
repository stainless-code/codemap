# Written types, once for all languages

> **Status:** agreed on 31 December 2026. Step 1 is built, with a first part of step 2: parameters, fields and results in Python. Go has a walk of its own. Rust has nothing yet.

`s.repo.Save()` leads to one method if somebody knows what `s` is, what `repo` is in it, and what has a `Save`. Codemap follows only what the code says itself: it doesn't infer. What isn't written stays possible.

## TypeScript has it already, and it becomes the shared piece

`symbols.value_type` and `calls.receiver_type` hold a **way**, and `codemap_names/src/calls/receivers.rs` walks it. That code knows no syntax of TypeScript. It needs two things from a language: what a name means in a place, and which members a type has. So no second piece beside it: the format stays, the walk stays, and these two questions go to the language of the file.

## What stands where

| Column                                                  | Holds                                          | Example in Go                                                   |
| ------------------------------------------------------- | ---------------------------------------------- | --------------------------------------------------------------- |
| `symbols.value_type` of a field, a variable, a constant | its written type, or the way to its value      | `repo *Repo` → `"Repo"`                                         |
| `symbols.value_type` of a function, a method            | what a call gives, as declared                 | `(*Store, error)` → `{"0": "Store", "1": "error"}`              |
| `symbols.value_type` of a name for another type         | that type                                      | `type All []Store` → `{"[]": "Store"}`                          |
| `calls.receiver_type`                                   | the way to the object in front of the last dot | `s.repo.Save()` with `s Store` → `[{"type": "Store"}, ".repo"]` |
| `type_heritage`                                         | bases, embedded types, traits                  | `struct { Base }` → `extends Base`                              |

**The format hardly changes.** A way is a type's name, or a root and steps: `["Open", [], ".0", ".repo"]` is "what `Open()` gives, the first of it, its `repo`". These agreements let other languages say what they need:

- **What holds others is an object with the property `[]`**, and `{}` for the keys: `map[string]*Store`, `dict[str, Store]` and `HashMap<String, Store>` are `{"{}": "string", "[]": "Store"}`. An index or a loop is the step `.[]`. Rust writes `Option<T>` and `Result<T, E>` as `{"?": T}`, and `?`, `unwrap()` and `if let Some(x)` as the step `.?`.
- **The nth of several results is `.0`, `.1`.** TypeScript writes tuples like this already.
- **What a call gives is the property `()`.** A field with a function in it, `handler func(int) *Item`, is `{"()": "Item"}`. So a lock needs nothing of its own: `Mutex<T>` is `{"lock": {"()": {"?": T}}}`.
- **One of several types has the method:** `{"one_of": ["Matcher", "Clone"]}` for a type parameter with two bounds in Rust. If two of them have it, the call stays possible. This is the only new thing for the walk.

**A type of its own is no other name.** `type All []Store` in Go can have methods, and so can a newtype in Rust and a `NewType` in Python. It has a `class_scope_id` like a class, and the walk looks for a method only among its own members. For an element it goes on through `value_type`. An alias, `type A = B`, has no `class_scope_id`, and the walk goes through it at once.

## What an extractor has to say

1. Of each field, variable, parameter and function: the written type as a way, without `*`, `&`, `Optional`, `Box` or `Arc`, because a call goes through them.
2. Of each method call: the way to its object. **A local that is no row in `symbols` is written out**: with `r *Reg`, `r.Get()` has `"Reg"`.
3. Of a type parameter with a bound: the bound. The method is the one that is declared there.
4. Nothing, if it isn't certain: a type parameter without a bound, a union of two types, a variable that gets a second value of another kind.

What is written and still not certain differs, so each language has its own list with a known answer for each entry. In Python, a result behind a decorator counts only if the decorator keeps it, `type[Reg]` is the class and not an object, `Self` is the class of the object, and `async def` gives its result only behind `await`.

A way is at most 200 characters long. Longer ones are left out.

`codemap_facts` gets a small type that writes the format, so that nobody puts JSON together by hand. `codemap_js` keeps its own, which lives in the arena.

## What linking asks a language

`Receivers::meaning` in `codemap_names/src/calls/receivers.rs` answers the first question: `Store`, `store.Store` or `crate::store::Store`, from this place, is a symbol or a module. It goes by the language of the file. The second one, where members of a type stand besides its body (all files of the package in Go, `impl` blocks in Rust), comes with the first language that needs it, in `ClassMembers::find`.

The walk itself is shared: fields, results, aliases, elements, bases and embedded types, how deep it goes, and circles.

**Which method counts:** the type's own first, then those that stand beside it, then those of its bases, embedded types and traits, with their bodies. If two bases give the same name, the call stays possible.

**A value of an interface or a trait** leads to the method that is declared there. Who implements it is found from there, as today with `implements`.

**A member that isn't found isn't always missing.** The call is possible, not unresolved, if the type has a base outside of the project, answers for unknown names (`__getattr__`), or a check before the call (`isinstance`) may have made it something else.

## Updates

Nothing new to remember. `call_sources` has every file that a call asked, also without an answer, since `rust/new-names`. `surface.rs` compares `value_type` before and after, so a field with another type is seen as a change that others can see. Two additions:

- **In Go, the files of a package share their names.** A new method in `b.go` counts as one of each file of the package. `follow` in `reach.rs` treats them like barrels of each other.
- **A member that stands beside its type counts as a change of the file with the type.** Whoever looked for a member there has asked that file, also if the `impl` block or the method in another file came later.

## The proof

- **Wrong links count more than missing ones.** For each language, SCIP or Pyright judges all links in real projects: at most 1 % may be wrong. Links by name alone are wrong in 32 % of the calls.
- **A known answer for each rule** that is easy to get wrong, first of all for a type of its own and an alias in Go, Rust and Python.
- **Random edits** for each language, each step compared with a new index.

**Measured for Python** on 31 December 2026, with Pyright as the judge: of 2,199 links over written types in litestar, mealie, Django and opentelemetry-python, one is wrong.

| Project              | Method calls with a link before | With the walk |
| -------------------- | ------------------------------: | ------------: |
| litestar             |                           1,335 |         2,107 |
| mealie               |                           2,790 |         3,566 |
| opentelemetry-python |                           3,244 |         4,332 |
| Django               |                          32,752 |        33,604 |

## What it costs

- **TypeScript: nothing.** The same rows, byte for byte, in excalidraw and vite, and the same walk. Which language a file has is asked once for each call, as today for Python.
- **Python:** 1 % more work for a full index of Django, 47.2 instead of 46.7 billion instructions, and 0.3 % more room.

## What isn't written

The call keeps its place in the answers as possible. **The reason isn't stored:** whoever shows the call lets the walk run again and gets the step where it ended: "nobody says what `repo` in `Store` is", or "`Get()` declares no result". So an index gets no larger, and the reason never gets old.

## Order

1. **Built:** the writer, `Way` in `codemap_facts`, and TypeScript and Python behind one walk.
2. Python writes ways, in `codemap_python/src/written.rs`. **Built:** `Store`, `store.Store`, `"Store"`, `Store | None` and `Optional[Store]` of parameters, of fields in the body of a class, and of results, also behind `await`. **Open:** `self.x = x` from an annotated parameter, `x = Store()`, loops over `list[Store]`, `with`, `Self`, and `isinstance` on a field. The known answers are in `codemap_index/tests/updates/written.rs`. ("names")
3. Go has a walk of its own already. It moves behind the shared one if a comparison over eight projects shows at least as many links, no more wrong ones, and less code. ("query")
4. Rust: `impl` blocks, `?`, traits. ("read")

## Later, if the numbers ask for it

- An alias with a type argument, `type AppResult<T> = Result<T, Error>`.
- `Deref` in Rust, `impl<T> Trait for T`, and associated types. Until then these calls stay possible.
