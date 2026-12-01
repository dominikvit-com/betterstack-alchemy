import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";
import { betterStackDark, betterStackLight } from "./ec-themes.mjs";
import { sidebar } from "./src/sidebar.ts";

export default defineConfig({
  // The deployed URL (canonical links, sitemap): SITE_URL if set, else the
  // production domain Vercel gives the build (a host name, no scheme).
  site:
    process.env.SITE_URL ||
    (process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
      : undefined),
  trailingSlash: "ignore",
  devToolbar: { enabled: false },
  // <Snippet> reads ../examples/docs-snippets; let the dev server serve it.
  vite: { server: { fs: { allow: [".."] } } },
  integrations: [
    starlight({
      title: "betterstack-alchemy",
      description:
        "Unofficial, community-maintained Alchemy provider for Better Stack: monitoring, on-call, telemetry, error tracking and Better Stack Cloud as TypeScript.",
      favicon: "/favicon.svg",
      head: [
        {
          tag: "link",
          attrs: { rel: "apple-touch-icon", sizes: "180x180", href: "/apple-touch-icon.png" },
        },
      ],
      customCss: [
        "@fontsource-variable/inter",
        "@fontsource-variable/geist",
        "@fontsource-variable/geist-mono",
        "./src/styles/theme.css",
        "./src/styles/custom.css",
      ],
      components: {
        Header: "./src/components/starlight/Header.astro",
        SiteTitle: "./src/components/starlight/SiteTitle.astro",
        Footer: "./src/components/starlight/Footer.astro",
        Sidebar: "./src/components/starlight/Sidebar.astro",
      },
      social: [
        {
          icon: "github",
          label: "GitHub",
          href: "https://github.com/dominikvit-com/betterstack-alchemy",
        },
      ],
      editLink: {
        baseUrl: "https://github.com/dominikvit-com/betterstack-alchemy/edit/main/website/",
      },
      lastUpdated: false,
      // Our own 404 page (src/content/docs/404.md) renders through the docs route.
      disable404Route: true,
      sidebar,
      // Each section (src/sections.ts) shows only its own sidebar.
      routeMiddleware: "./src/routeData.ts",
      expressiveCode: {
        themes: [betterStackDark, betterStackLight],
        useStarlightUiThemeColors: false,
        styleOverrides: {
          borderRadius: "10px",
          borderColor: "transparent",
          codeFontFamily: "var(--sl-font-mono)",
          codeFontSize: "0.875rem",
          codeLineHeight: "1.5rem",
          codePaddingInline: "1rem",
          uiFontFamily: "var(--sl-font)",
          // Quiet diff/mark rows like Better Stack's highlighted lines: a
          // faint tint with a coloured 2px accent, not saturated blocks.
          textMarkers: {
            backgroundOpacity: "16%",
            lineMarkerAccentWidth: "2px",
          },
          frames: {
            frameBoxShadowCssValue: "none",
            shadowColor: "transparent",
            editorTabBarBackground: "transparent",
            editorActiveTabBackground: "transparent",
            editorActiveTabIndicatorTopColor: "transparent",
            editorActiveTabIndicatorBottomColor: "transparent",
            editorTabBarBorderBottomColor: "transparent",
            terminalTitlebarBackground: "transparent",
            terminalTitlebarBorderBottomColor: "transparent",
            terminalTitlebarDotsOpacity: "0",
            terminalBackground: "transparent",
          },
        },
      },
    }),
  ],
});
