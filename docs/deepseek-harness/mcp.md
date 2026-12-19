# Use the MCP server from DeepSeek Harness

The `@agent-wechat/mcp-server` npm package turns the agent-wechat daemon's HTTP API into [Model Context Protocol](https://modelcontextprotocol.io) tools over stdio. Any MCP client can use it — Claude Code, Codex, Cursor, DeepSeek Harness and other agent frameworks.

MCP is a lighter alternative to the channel plugin: it exposes two tools, `wechat_status` and `wechat_push` (one-way text notifications). The [plugin](./setup.md) instead receives messages and replies from your account.

Before you start you need a running daemon (see [Connect your account](https://thisnick.github.io/agent-wechat/start/connect/)) and an API token (see [API tokens](https://thisnick.github.io/agent-wechat/api/tokens/)).

## Tools

| Tool | Token scope | What it does |
| --- | --- | --- |
| `wechat_status` | `read` | Daemon connection status and the account list. Never returns the token. |
| `wechat_push` | `send` | One-way text notification to a chat; can also look up the outcome of an earlier send. |

Create a dedicated least-privilege token for MCP instead of reusing the admin token:

```bash
wx tokens create my-mcp --accounts ACCOUNT_ID --scopes read --scopes send
```

`wechat_status` works with `read` alone; `wechat_push` needs `send`.

## Configuration

With the `dsh-mcp-manager` plugin:

```yaml
- insert:
    - id: agent-wechat
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: agent-wechat
        transport: stdio
        command: npx
        args: ["-y", "@agent-wechat/mcp-server"]
        env:
          AGENT_WECHAT_TOKEN_FILE: /srv/agent-wechat/api-token
```

Tools appear to the model as `mcp__agent-wechat__wechat_status` and `mcp__agent-wechat__wechat_push`.

> **Token safety**
>
> - Prefer `--token-file` or `AGENT_WECHAT_TOKEN_FILE` over `AGENT_WECHAT_TOKEN` so the secret never appears in the client's command line or config export.
> - The server never logs the token and never returns it through a tool result.

> **Good to know**
>
> - `needs_review` means unknown, not failed: WeChat may still have accepted the message. Look it up by key before doing anything else.
> - `wechat_push` sends text only. For attachments use the HTTP API or the CLI.
> - Every client sharing the token shares the same WeChat account set: the daemon is one login per account, not one per client.

The package itself — configuration precedence, `client.toml`, push delivery and readback — is documented upstream in [MCP server](https://thisnick.github.io/agent-wechat/use/mcp/).
