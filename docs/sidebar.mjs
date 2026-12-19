/**
 * Docs sidebar. Read by astro.config.mjs.
 *
 * - Items are slugs only. The sidebar shows each page's own `title`, so a translated
 *   page shows its translated title; never add a `label` to an item.
 * - Every group needs a translation for every locale in locales.mjs, keyed by the
 *   locale's `lang`.
 * - Every page except the home page appears exactly once.
 *
 * What belongs in each section is described in docs/AGENTS.md.
 */
export const sidebar = [
  {
    label: "Get started",
    translations: { "zh-CN": "开始使用" },
    items: ["deepseek-harness/requirements", "deepseek-harness/setup", "deepseek-harness/modes"],
  },
  {
    label: "Use it",
    translations: { "zh-CN": "使用指南" },
    items: [
      "deepseek-harness/access",
      "deepseek-harness/tools",
      "deepseek-harness/read-receipts",
      "deepseek-harness/stickers",
      "deepseek-harness/calling",
      "deepseek-harness/call-memory",
    ],
  },
  {
    label: "MCP server",
    translations: { "zh-CN": "MCP 服务" },
    items: ["deepseek-harness/mcp"],
  },
  {
    label: "Reference",
    translations: { "zh-CN": "参考文档" },
    items: ["reference/tools", "reference/configuration"],
  },
];

/** The sidebar in Starlight's format. */
export const starlightSidebar = sidebar.map(({ label, translations, items }) => ({
  label,
  translations,
  items: items.map((slug) => ({ slug })),
}));
