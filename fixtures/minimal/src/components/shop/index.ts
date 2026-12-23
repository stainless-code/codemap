// Barrel re-export — exercises `re_export_source` on `exports` rows + the
// `find-barrel-files` recipe.
export { FormatPrice, ShopButton } from "./ShopButton";
export { ProductCard } from "./ProductCard";
// Star barrel — `exports.name = '*'` + star-resolved `re_export_chains`.
export * from "./ApiBridge";

// Default re-export shape — for `is_default = 1` coverage on `exports`.
export { default as PrimaryShopButton } from "./ShopButton.default";
