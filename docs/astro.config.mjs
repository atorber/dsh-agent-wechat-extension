import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";
import { remarkBasePath } from "./plugins/remark-base-path.mjs";
import { remarkHeadingIds } from "./plugins/remark-heading-ids.mjs";
import { locales, translatedLocales } from "./locales.mjs";
import { starlightSidebar } from "./sidebar.mjs";
import { remarkMermaid } from "./plugins/remark-mermaid.mjs";
import { ogImage } from "./plugins/og-image-integration.mjs";

const base = "/dsh-agent-wechat-extension";
const site = "https://atorber.github.io";

// Pages of the previous Jekyll site, kept working for existing links.
const moved = Object.fromEntries(
  ["access", "call-memory", "calling", "mcp", "modes", "read-receipts", "requirements", "setup", "stickers", "tools"].map((page) => [
    `deepseek-harness/${page}.html`,
    `deepseek-harness/${page}`,
  ]),
);

export default defineConfig({
  site,
  base,
  redirects: Object.fromEntries(
    Object.entries(moved).flatMap(([from, to]) => {
      const [path, fragment] = to.split("#");
      const target = (prefix) => `${base}${prefix}/${path}${path ? "/" : ""}${fragment ? `#${fragment}` : ""}`;
      return ["", ...translatedLocales.map((locale) => `/${locale}`)].map((prefix) => [`${prefix}/${from}`, target(prefix)]);
    }),
  ),
  markdown: {
    remarkPlugins: [remarkBasePath(base, translatedLocales), remarkHeadingIds(), remarkMermaid()],
  },
  integrations: [
    ogImage(),
    starlight({
      title: "dsh-agent-wechat-extension",
      description: "WeChat channel plugin for DeepSeek Harness (DSH).",
      defaultLocale: "root",
      locales,
      customCss: ["./src/styles/custom.css"],
      components: {
        Head: "./src/components/Head.astro",
        MarkdownContent: "./src/components/MarkdownContent.astro",
      },
      social: {
        github: "https://github.com/atorber/dsh-agent-wechat-extension",
      },
      sidebar: starlightSidebar,
    }),
  ],
});
