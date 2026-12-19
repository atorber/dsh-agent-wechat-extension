# dsh-agent-wechat-extension 文档（简体中文）

DeepSeek Harness（DSH）微信通道插件 `@atorber/dsh-agent-wechat-extension` 的用户文档，由 [agent-wechat](https://github.com/thisnick/agent-wechat) 文档站中与 DeepSeek Harness 相关的部分迁移而来。

| 页面 | 内容 |
| --- | --- |
| [插件在整体方案中的位置](./deepseek-harness/requirements.md) | 插件在 DSH、守护进程与微信之间的位置，以及需要准备什么 |
| [快速上手](./deepseek-harness/setup.md) | 安装 bundle、配置 token 与准入、设置页面 |
| [运行模式](./deepseek-harness/modes.md) | 外接 daemon 与托管 daemon |
| [谁能得到回复](./deepseek-harness/access.md) | 私聊/群聊准入策略、mention 门控 |
| [智能体工具](./deepseek-harness/tools.md) | 工具层级、引用回复、消息推送 |
| [已读回执](./deepseek-harness/read-receipts.md) | `readPolicy` 三态与正在输入提示 |
| [收藏表情](./deepseek-harness/stickers.md) | owner 工具管理收藏表情 |
| [通话](./deepseek-harness/calling.md) | 语音通话、会议、咨询模式 |
| [记住此前的通话](./deepseek-harness/call-memory.md) | 按联系人的通话记忆 |
| [在 DSH 中使用 MCP 服务](./deepseek-harness/mcp.md) | 通过 agent-wechat MCP 服务把 DSH 接入守护进程 |

[English](../README.md)

指向 `thisnick.github.io/agent-wechat` 的链接是上游 agent-wechat 文档站中守护进程、CLI 与 API 的页面，本仓库不再复制这些内容。
