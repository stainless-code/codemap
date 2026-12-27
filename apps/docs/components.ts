import { defineComponents } from "blume";

import Footer from "./components/blume/Footer.astro";
import Header from "./components/blume/Header.astro";
import Pagination from "./components/blume/Pagination.astro";
import Sidebar from "./components/blume/Sidebar.astro";

export default defineComponents({
  layout: {
    Footer,
    Header,
    // Theme radius (rounded-blume) instead of built-in pill corners.
    Pagination,
    Sidebar,
  },
});
