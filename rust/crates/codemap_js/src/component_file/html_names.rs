//! The elements that browsers know. A component with one of these names can't be
//! used under it, except with a capital letter.

/// From <https://github.com/vuejs/core/blob/v3.5.47/packages/shared/src/domTagConfig.ts>,
/// and what Vue itself has. Sorted.
const NAMES: &str = "a abbr address animate animateMotion animateTransform area article aside audio \
annotation annotation-xml b base bdi bdo blockquote body br button canvas caption circle cite \
clipPath code col colgroup component data datalist dd defs del desc details dfn dialog discard div \
dl dt ellipse em embed feBlend feColorMatrix feComponentTransfer feComposite feConvolveMatrix \
feDiffuseLighting feDisplacementMap feDistantLight feDropShadow feFlood feFuncA feFuncB feFuncG \
feFuncR feGaussianBlur feImage feMerge feMergeNode feMorphology feOffset fePointLight \
feSpecularLighting feSpotLight feTile feTurbulence fieldset figcaption figure filter footer \
foreignObject form g h1 h2 h3 h4 h5 h6 hatch hatchpath head header hgroup hr html i iframe image \
img input ins kbd label legend li line linearGradient link main map mark marker mask math menu \
mesh meshgradient meshpatch meshrow meta metadata meter mpath nav noscript object ol optgroup \
option output p param path pattern picture polygon polyline pre progress q radialGradient rect rp \
rt ruby s samp script section select set slot small solidcolor source span stop strong style sub \
summary sup svg switch symbol table tbody td template text textPath textarea tfoot th thead time \
title tr track tspan u ul unknown use var video view wbr";

/// Whether browsers know an element with this name.
pub fn is_html(name: &str) -> bool {
    NAMES.split(' ').any(|known| known == name)
}
