# Read receipts

When the plugin marks a WeChat chat as read on your phone and other devices.

The `readPolicy` setting controls **when** a read receipt is sent for an admitted
message:

| `readPolicy` | When the chat is marked read |
| --- | --- |
| `on_inbound` (default) | Right after the message passes admission, before any media is fetched |
| `on_model_dispatch` | After the message has been handed to the agent turn |
| `never` | Never — chats stay unread |

Denied messages never trigger a read receipt: admission runs first, so a
message the policy rejects costs no read-state change and no media bytes.

The plugin reads the chat's current `readStateVersion` and posts it with the
mark-read request, so the daemon refuses a stale version instead of silently
marking a chat that changed in the meantime. The request is best-effort: an
unreachable daemon, an unsupported chat, or a refused version never blocks the
message or crashes the host.

> **Read ≠ understood**
>
> Marking a chat read only updates the unread badge on your devices. It says
> nothing about whether the agent answered, and a `needs_review` or uncertain
> outbound send never triggers a read receipt on its own.

> **Typing indicator**
>
> In one-to-one chats the plugin also shows a **typing** indicator while the
> agent turn is running, and clears it when the turn's reply has been delivered.
> Group chats, Official Accounts and built-in system chats never receive it.
 