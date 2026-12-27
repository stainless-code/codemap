---
"@stainless-code/codemap": minor
---

**Calls on a required module lead to the function.** After `const lib = require("./lib")`, the call `lib.run()` now has a target, like after `import * as lib from "./lib"`, also through a barrel and under an exported name. In MobX, whose tests are written like this, `impact` finds hundreds of callers more.

Codemap rebuilds your index once.
