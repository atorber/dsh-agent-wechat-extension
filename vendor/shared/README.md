# Vendored `@agent-wechat/shared`

This directory holds a vendored copy of `@agent-wechat/shared` (v3.11.0, MIT license — see [`LICENSE`](./LICENSE)) extracted from `agent-wechat/packages/shared` so `dsh-agent-wechat-extension` builds and runs standalone without the monorepo.

To sync updates from upstream `agent-wechat/packages/shared`:

1. Copy `src/`, `package.json`, `tsconfig.json`, and `LICENSE` into `vendor/shared/`.
2. Run `pnpm build`, `pnpm typecheck`, and `pnpm test` from the repository root.
