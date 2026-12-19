# Writing the docs site

Read this before you add or change anything under `docs/src/content/docs/`. The site is built with [Starlight](https://starlight.astro.build) (Astro), the same framework as the [agent-wechat documentation](https://thisnick.github.io/agent-wechat/), and `.github/workflows/deploy-docs.yml` publishes it to GitHub Pages on every push that touches `docs/`.

## Sections

The sidebar is defined in `docs/sidebar.mjs`, and every page belongs to exactly one section. Each section answers one question.

| Section | Answers | Belongs here | Not here |
| --- | --- | --- | --- |
| Get started | "How do I get the plugin running?" | Where the plugin fits, the quick setup, the run modes | Every option and key; anything after the first message works |
| Use it | "How do I do X?" | Who the bot answers, agent tools, read receipts, stickers, calls, call memory | Tool parameter lists and config key lists (Reference) |
| MCP server | "How do I use the daemon without the channel?" | The `dsh-mcp-manager` wiring and the two MCP tools | The MCP package itself (documented upstream) |
| Reference | "What exactly does this tool or key do?" | Generated pages: tools, configuration | Tutorials and scenarios |

## Where a topic goes

Find the page that owns the topic and add to it.

| Topic | Page |
| --- | --- |
| Where the plugin fits, what you need | `deepseek-harness/requirements` |
| Install the bundle, store the token, the settings page | `deepseek-harness/setup` |
| External or managed daemon | `deepseek-harness/modes` |
| Which chats the agent answers | `deepseek-harness/access` |
| What the agent can do, message push | `deepseek-harness/tools` |
| Read receipts and the typing indicator | `deepseek-harness/read-receipts` |
| Saved stickers | `deepseek-harness/stickers` |
| Voice calls, conferences, consultation | `deepseek-harness/calling` |
| Per-contact call memory | `deepseek-harness/call-memory` |
| The MCP server from DeepSeek Harness | `deepseek-harness/mcp` |
| Every tool parameter and config key | Generated `reference/` pages: change the description in `src/tools/catalog.ts` and run `pnpm interfaces`, or add a note in `docs/reference-notes/` |

A new page needs a new **scenario**, not a new feature. When you do add one, list it in `docs/sidebar.mjs` and in the table above.

## How much detail

- What to do and what the reader will see. One short example per page. Edge cases go in a "Good to know" `<Aside>` at the end, a few bullets at most.
- **Don't hand-write lists of tool parameters or config keys.** `docs/scripts/generate-reference.mjs` builds the reference pages from `interfaces/` before every docs build; they aren't committed or translated. To improve them, write the description in the plugin's tool catalog or config shape. To add an example or context above a generated page, add `docs/reference-notes/<page>.md`.
- Don't describe stubs, unverified or planned behavior as working.

## Style

- Start each page with the task or the answer. Use `<Steps>` for ordered setup steps and show the command's output.
- Write plain sentences for a reader who hasn't seen the code.
- Prefer a table, a diagram (a `mermaid` code block, rendered at build time) or an example to a paragraph.
- Keep pages to roughly 600 words.
- Page titles are short task phrases ("Who the bot answers"). The sidebar shows each page's `title`, so choose one that also works as a sidebar label.

## Mechanics

- Write the English page under `docs/src/content/docs/` and the Chinese page under `docs/src/content/docs/zh-cn/` in the same change; there is no translation bot here.
- Link to other pages with absolute slugs, such as `/deepseek-harness/tools/#message-push`. The remark plugin adds the site base path and, on Chinese pages, the locale. Links to the daemon, CLI and API point at the upstream site: `https://thisnick.github.io/agent-wechat/...`.
- Give a heading that pages link to an explicit ID in both languages (`## Message push \{#message-push}`), so anchors are the same in every language.
- Moving or renaming a page needs an entry in `moved` in `docs/astro.config.mjs`, so old links keep working.
- Run `pnpm --filter @atorber/dsh-agent-wechat-extension-docs build` and fix what it reports.
