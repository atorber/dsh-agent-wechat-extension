Every tool the plugin can give your agent, with its parameters. The listing is
generated from the plugin's tool catalog, so it always matches the shipped bundle.

A tool's **availability** decides when the agent sees it:

| Availability | Meaning |
| --- | --- |
| `enabled by default` | Any admitted agent, for the chat it is handling. See [Agent tools](/deepseek-harness/tools/#current-chat). |
| `owner DM only` | Only in a direct chat with a sender listed in `tools.ownerAllowFrom`. See [Agent tools](/deepseek-harness/tools/#owner-dm-only). |
| `opt-in via tools.grants.archive` | Off until granted in `tools.grants.archive`. See [Agent tools](/deepseek-harness/tools/#opt-in-archive-default-deny). |
| `opt-in via calls config` | Off until calling is configured. See [Set up calling](/deepseek-harness/calling/). |
| `opt-in via push config` | Off until message push is armed with `push.enabled: true`. See [Agent tools](/deepseek-harness/tools/#message-push). |
