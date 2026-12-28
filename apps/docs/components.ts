import { defineComponents } from "blume";

import Footer from "./components/blume/Footer.astro";
import Header from "./components/blume/Header.astro";
import MobileMenu from "./components/blume/MobileMenu.astro";
import Pagination from "./components/blume/Pagination.astro";
import Code from "./components/content/Code.astro";

export default defineComponents({
  layout: {
    Footer,
    Header,
    MobileNav: MobileMenu,
    // Theme radius (rounded-blume) instead of built-in pill corners.
    Pagination,
  },
  mdx: { code: Code },
});
