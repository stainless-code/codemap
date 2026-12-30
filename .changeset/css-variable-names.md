---
"@stainless-code/codemap": patch
---

**`css_variables` names the variable in a value such as `var(--space)`.** Before, the value was `var([object Object])`, and `env([object Object])` for `env()`. Inside another function, such as `calc()`, the variable is still missing. The index is built again once after the update.
