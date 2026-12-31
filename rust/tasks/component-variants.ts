/**
 * A Vue app and a Nuxt app with a layer, for `updates.ts`. Each file has several
 * versions, so that names come, go, hide each other and move to another file.
 */
const vue = (script: string, template: string) =>
  `<script setup lang="ts">\n${script}\n</script>\n\n<template>\n  ${template}\n</template>\n`;

export const COMPONENT_VARIANTS: Record<string, readonly string[]> = {
  "package.json": ['{ "name": "w", "workspaces": ["*"] }'],
  "plain/package.json": ['{ "name": "plain", "dependencies": { "vue": "3" } }'],
  "plain/prices.ts": [
    "export const total = (n: number) => n;\nexport function format(n: number) {\n  return `${n}`;\n}\nexport const vFocus = {};\n",
    "export const total = 1;\nexport type format = string;\n",
    'export { total } from "./money";\nexport const format = 2;\n',
    'export * from "./money";\n',
  ],
  "plain/money.ts": [
    "export const total = 2;\nexport const vFocus = {};\n",
    "export const money = 2;\n",
  ],
  "plain/Shop.vue": [
    vue(
      'import { total, format, vFocus } from "./prices";\nimport Card from "./Card.vue";\nconst sum = total(1);\nfunction buy() {\n  total(2);\n}',
      '<Card v-focus :sum @click="buy">{{ format(sum) }}</Card>',
    ),
    vue(
      'import { total } from "./prices";\nimport Card from "./Card.vue";',
      '<card v-for="total in 3" :key="total" /><b @click="total()" />',
    ),
    "<script>\nimport { total } from './prices'\nexport default { methods: { buy() { total() } } }\n</script>\n<template><b @click=\"buy\">{{ total }}</b></template>\n",
    vue('import { total } from "./prices";', "<b>{{ total( }}</b>"),
    '<script setup>\nimport { total } from "./prices"\n</script>\n<template lang="pug">\nb {{ total(1) }}\n</template>\n',
    "<template><b></template>\n",
  ],
  "plain/Card.vue": [
    vue(
      "defineProps<{ sum: number }>();\ndefineEmits<{ click: [] }>();",
      "<slot />",
    ),
    "<template><slot /></template>\n",
    '<script lang="ts">\nexport const kind = 1;\n</script>\n<template><p /></template>\n',
  ],
  "plain/main.ts": [
    'import Shop from "./Shop.vue";\nimport { kind } from "./Card.vue";\nmount(Shop, kind);\n',
    'import Card from "./Card.vue";\nexport { default as Shop } from "./Shop.vue";\nmount(Card);\n',
  ],
  "plain/main.test.ts": [
    'import { Shop } from "./main";\nit("mounts", () => Shop);\n',
  ],
  "nuxt/nuxt.config.ts": [
    "export default defineNuxtConfig({});\n",
    "export default defineNuxtConfig({ ssr: false });\n",
  ],
  "nuxt/package.json": [
    '{ "name": "nuxt-app", "dependencies": { "nuxt": "^4.0.0" } }',
  ],
  "nuxt/app/composables/useCart.ts": [
    "export const useCart = () => useStock();\nexport type Cart = { id: number };\n",
    "export const useCart = () => 1;\nexport const useStock = () => 2;\n",
    "export default () => 3;\n",
    "const useCart = 1;\n",
  ],
  "nuxt/app/composables/stock/index.ts": [
    "export function useStock() {\n  return money(1);\n}\n",
    "export const useOther = 1;\n",
  ],
  "nuxt/app/composables/stock/deep.ts": ["export const useDeep = 1;\n"],
  "nuxt/app/utils/money.ts": [
    "export const money = (n: number) => n;\n",
    'export { money } from "../composables/useCart";\n',
  ],
  "nuxt/app/components/Price.vue": [
    vue("const cart = useCart();", "<b>{{ money(cart) }}</b>"),
    vue(
      'import { useCart } from "../composables/useCart";\nconst cart: Cart = useCart();',
      "<CommonTagList>{{ cart }}</CommonTagList>",
    ),
  ],
  "nuxt/app/components/common/TagList.vue": [
    "<template><Price /><LazyPrice /></template>\n",
    "<template><common-tag-list /></template>\n",
  ],
  "nuxt/app/pages/index.vue": [
    vue(
      "const { a } = useCart();\nconst b = (useStock: number) => useStock;",
      "<CommonTagList /><BaseBar :a />{{ useDeep }}",
    ),
    vue("const money = 1;", "<Price>{{ money }}{{ useStock() }}</Price>"),
  ],
  "nuxt/layers/base/nuxt.config.ts": ["export default defineNuxtConfig({});\n"],
  "nuxt/layers/base/components/BaseBar.vue": [
    "<template><Price />{{ useCart() }}</template>\n",
  ],
  "nuxt/layers/base/composables/useCart.ts": [
    "export const useCart = () => 9;\nexport const useBase = () => useCart();\n",
    "export const useBase = 1;\n",
  ],
  "nuxt/server/utils/db/query.ts": ["export const query = () => 1;\n"],
  "nuxt/server/api/cart.ts": [
    "export default defineEventHandler(() => query() + useCart());\n",
    "export default () => tax();\n",
  ],
  "nuxt/shared/utils/tax.ts": [
    "export const tax = () => 1;\n",
    "export const tax = 1;\nexport const query = 2;\n",
  ],
  "nuxt/test/price.test.ts": [
    'import Price from "../app/components/Price.vue";\nit("shows", () => Price);\n',
  ],
};
