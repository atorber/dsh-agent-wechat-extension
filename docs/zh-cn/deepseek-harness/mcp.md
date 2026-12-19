# 在 DeepSeek Harness 中使用 MCP 服务

`@agent-wechat/mcp-server` npm 包把 agent-wechat 守护进程的 HTTP API 封装成基于 stdio 的[模型上下文协议（MCP）](https://modelcontextprotocol.io)工具。任何 MCP 客户端都能使用——Claude Code、Codex、Cursor、DeepSeek Harness 以及其他智能体框架。

MCP 是通道插件之外的轻量方案：它只提供两个工具，`wechat_status` 和 `wechat_push`（单向文本通知）。[插件](./setup.md)则会接收消息，并以你的账号回复。

开始之前，你需要一个正在运行的守护进程（见[连接账号](https://thisnick.github.io/agent-wechat/start/connect/)）和一个 API 令牌（见 [API 令牌](https://thisnick.github.io/agent-wechat/api/tokens/)）。

## 工具

| 工具 | 令牌权限 | 作用 |
| --- | --- | --- |
| `wechat_status` | `read` | 守护进程连接状态与账号列表，绝不返回令牌。 |
| `wechat_push` | `send` | 向会话发送单向文本通知；也可查询先前发送的结果。 |

为 MCP 创建专用的最小权限令牌，不要复用管理员令牌：

```bash
wx tokens create my-mcp --accounts ACCOUNT_ID --scopes read --scopes send
```

`wechat_status` 仅需 `read` 权限；`wechat_push` 需要 `send` 权限。

## 配置

通过 `dsh-mcp-manager` 插件：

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

工具会以 `mcp__agent-wechat__wechat_status` 和 `mcp__agent-wechat__wechat_push` 的形式呈现给模型。

> **令牌安全**
>
> - 优先用 `--token-file` 或 `AGENT_WECHAT_TOKEN_FILE` 而不是 `AGENT_WECHAT_TOKEN`，避免密钥出现在客户端命令行或配置导出中。
> - 服务端不会记录令牌，也不会通过工具结果返回令牌。

> **使用提示**
>
> - `needs_review` 表示结果未知而非失败：微信可能已接收。先按幂等键查询再做其他事。
> - `wechat_push` 只能发文本。发附件请用 HTTP API 或 CLI。
> - 共用令牌的所有客户端共享同一套微信账号：守护进程每个账号只登录一次，而不是每个客户端各登录一次。

这个包本身——配置优先级、`client.toml`、推送投递与读回——见上游文档 [MCP 服务](https://thisnick.github.io/agent-wechat/use/mcp/)。
