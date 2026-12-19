# How the plugin fits in

agent-wechat runs your WeChat account without the WeChat app. It talks to WeChat directly and keeps your chats in WeChat's own data format. You use it from a desktop app, the `wx` command-line tool, an OpenClaw agent, a DeepSeek Harness agent (this plugin) or your own code.

Something has to stay connected to WeChat: a program called the daemon (`wx serve`), also called the hub. Every client talks to it over an HTTP API.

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

Choose a DeepSeek Harness agent to answer WeChat chats: start with the [quick setup](./setup.md).

## Ways to run it

| Way | For | You need | Follow |
| --- | --- | --- | --- |
| **DeepSeek Harness plugin** | An AI agent that answers your chats in DSH | DeepSeek Harness and a daemon it can reach | [Quick setup](./setup.md) |

## What you need

| You need | Why |
| --- | --- |
| **DeepSeek Harness** | The host that loads this plugin and runs the agent. |
| **A daemon it can reach** | A running `wx serve` hub that is logged in to WeChat. See [Connect your account](https://thisnick.github.io/agent-wechat/start/connect/). |
| **WeChat on your phone** | You log in by scanning a QR code or approving on the phone. |
| **A computer to run the daemon**: Linux (x64 or ARM64), macOS (Apple Silicon) or Windows (x64 or ARM64) | The daemon stays connected to WeChat there. |
| **FFmpeg and FFprobe** | Used for voice and video sends and some image previews. The Docker image includes them. |

The daemon side — the other ways to run agent-wechat, what works today and what doesn't — is documented upstream in [Choose how to run it](https://thisnick.github.io/agent-wechat/start/requirements/).
