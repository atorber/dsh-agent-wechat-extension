# 插件在整体方案中的位置

agent-wechat 不依赖微信客户端即可运行你的微信账号。它直接与微信通信，并把聊天保存在微信自己的数据格式里。你可以通过桌面应用、`wx` 命令行工具、OpenClaw 智能体、DeepSeek Harness 智能体（本插件）或自己的代码来使用它。

必须有一个程序持续连接微信，称为守护进程（`wx serve`），也叫 hub。所有客户端都通过 HTTP API 与它通信。

```mermaid
flowchart LR
  App[Desktop app]
  CLI[wx CLI]
  OC[OpenClaw]
  DSH[DeepSeek Harness]
  Code[Your code]
  D["Daemon (hub)"]
  W[WeChat servers]
  App --> D
  CLI --> D
  OC --> D
  DSH --> D
  Code --> D
  D <--> W
```

想让 DeepSeek Harness 智能体来回复微信聊天，从[快速上手](./setup.md)开始。

## 运行方式

| 方式 | 适合 | 需要 | 跟着做 |
| --- | --- | --- | --- |
| **DeepSeek Harness 插件** | 让 AI 智能体在 DSH 中回复你的聊天 | DeepSeek Harness，以及它能访问到的守护进程 | [快速上手](./setup.md) |

## 你需要准备

| 你需要 | 为什么 |
| --- | --- |
| **DeepSeek Harness** | 加载本插件并运行智能体的宿主。 |
| **它能访问到的守护进程** | 一个已登录微信、正在运行的 `wx serve` hub。参见[连接账号](https://thisnick.github.io/agent-wechat/start/connect/)。 |
| **手机上的微信** | 登录时需要扫码或在手机上确认。 |
| **运行守护进程的电脑**：Linux（x64 或 ARM64）、macOS（Apple Silicon）或 Windows（x64 或 ARM64） | 守护进程在这台机器上保持与微信的连接。 |
| **FFmpeg 和 FFprobe** | 用于语音和视频发送以及部分图片预览。Docker 镜像已内置。 |

守护进程一侧的细节——agent-wechat 的其他运行方式、目前支持与暂不支持的功能——见上游文档[选择运行方式](https://thisnick.github.io/agent-wechat/start/requirements/)。
