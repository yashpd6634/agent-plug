# relaykit

**Let AI agents reach you, and wait for your answer.**

Coding agents (Claude Code, Cursor and others) increasingly run long tasks on their own. When they get stuck or need permission, they wait at a terminal you're not looking at. relaykit is the agent's line to you, on your phone:

| Tool          | What the agent does                                                           |
| ------------- | ----------------------------------------------------------------------------- |
| `notify`      | "Deploy finished ✅" / "Tests failed on step 3"                               |
| `ask`         | "Postgres or SQLite?" and waits for your typed reply or button tap            |
| `confirm`     | "About to run a database migration. Approve?" with **Approve / Deny** buttons |
| `check_reply` | Checks again later when you haven't answered yet                              |

Version 1 uses Telegram, runs locally and needs no hosting.

## Packages

| Package                                          | What it is                                             |
| ------------------------------------------------ | ------------------------------------------------------ |
| [`@yashpd6634/relaykit-mcp`](packages/local-mcp) | Local MCP server (`relaykit-mcp`) with the four tools  |
| [`@yashpd6634/relaykit`](packages/cli)           | CLI (`relaykit`) for scripts and CI                    |
| [`packages/core`](packages/core)                 | Shared core, bundled into both (not published)         |
| [`apps/remote-mcp`](apps/remote-mcp)             | Hosted server, notify only for now (planned for v3)    |
| [`skills/relaykit`](skills/relaykit/SKILL.md)    | Skill that teaches agents when to ask, and when not to |

## Setup

Every user connects **their own** Telegram bot. There is no shared relaykit bot, so your messages only pass between you and your bot.

1. **Create a bot.** Message [@BotFather](https://t.me/BotFather) and send `/newbot`. Use a bot just for relaykit: another program reading the same bot would take your replies.
2. **Connect it:**

   ```sh
   npx @yashpd6634/relaykit telegram setup
   ```

   Paste the token when asked (the input is hidden), then send your bot any message. Setup checks the token with Telegram, finds your chat, and saves both to `~/.relaykit/config.json`, readable only by you. Use a private chat: in a group, anyone could approve.

   Check it any time with `relaykit telegram status`. Remove it with `relaykit telegram forget`.

3. **Add the MCP server to your agent.** No token is needed in the agent's config. For Claude Code, put this in `.mcp.json`:

   ```json
   {
     "mcpServers": {
       "relaykit": {
         "command": "npx",
         "args": ["-y", "@yashpd6634/relaykit-mcp"]
       }
     }
   }
   ```

4. **Optional: install the skill** so agents use the tools well. Copy [`skills/relaykit`](skills/relaykit) to `~/.claude/skills/relaykit`. The MCP server also sends a short version of this guidance as its instructions.

## How waiting works

MCP clients give up on a tool call after a time limit, so `ask` and `confirm` wait briefly (45 seconds by default), then return:

```json
{ "status": "pending", "requestId": "3f9a1c2e", "waitedSeconds": 45 }
```

The agent then calls `check_reply` with that ID to keep waiting, or does other work first. Possible statuses:

- `answered` (with `answer`)
- `approved` / `denied`
- `pending`: no reply yet, never treated as approval
- `expired`: unanswered after 24 hours

While waiting, the server sends MCP progress notifications. Clients that support them can keep a call alive longer.

Pending requests are stored in `~/.relaykit/`, so several agent sessions and the CLI can share one bot. Whichever process reads a reply from Telegram records it, and the agent that asked picks it up.

**Matching replies to questions:** a Telegram reply to a question answers that question. A plain message answers the only open question. If several questions are open, the bot asks you to reply to a specific one rather than guess.

## CLI

```sh
relaykit notify "Nightly backup finished" --level success
relaykit ask "Which region?" -o eu-west-1 -o us-east-1      # prints the answer
relaykit confirm "Deploy v2.3 to production?" && ./deploy.sh
relaykit check-reply 3f9a1c2e --wait 60
```

| Exit code | Meaning                              |
| --------- | ------------------------------------ |
| 0         | Answered or approved                 |
| 1         | Error                                |
| 2         | No reply yet (prints the request ID) |
| 3         | Denied                               |

Add `--json` for machine-readable output. Ctrl+C stops waiting without cancelling the request.

## Configuration

`relaykit telegram setup` saves your bot token and chat ID to `~/.relaykit/config.json`. Environment variables override the saved values one by one, which suits CI and other machines where you'd rather not save a token. When the token comes from `TELEGRAM_BOT_TOKEN`, setup doesn't save it.

| Variable                     |                                                                      |
| ---------------------------- | -------------------------------------------------------------------- |
| `TELEGRAM_BOT_TOKEN`         | Bot token from @BotFather (overrides the saved one)                  |
| `TELEGRAM_CHAT_ID`           | The only chat allowed to answer (overrides the saved one)            |
| `RELAYKIT_LABEL`             | Name shown on messages (default: current folder)                     |
| `RELAYKIT_WAIT_SECONDS`      | MCP: default wait before `pending` (default 45, max 900)             |
| `RELAYKIT_REQUEST_TTL_HOURS` | Unanswered requests expire after this (default 24)                   |
| `RELAYKIT_HOME`              | Where config and pending requests are stored (default `~/.relaykit`) |

## Security

- Only messages and button presses from your saved chat (or `TELEGRAM_CHAT_ID`) count. Everything else is ignored without a response.
- The token is entered at a hidden prompt, checked with Telegram before it's saved, and stored in a file only you can read. It never needs to go in an agent's or project's config. It's never printed, and it's removed from error messages. `relaykit telegram forget` deletes it.
- Replies are untrusted text. They are returned as data, and the agent instructions say not to run them as commands.
- Request files are written with owner-only permissions.

## Development

```sh
bun install
bun run dev:cli -- telegram setup    # Bun loads .env automatically
bun run dev:local-mcp
bun test && bun run typecheck && bun run lint
bun run build                        # builds the CLI and MCP server
```

## Roadmap

- **v1:** Telegram, local MCP server, CLI and skill.
- **v2:** Slack, email and push (ntfy) channels, with routing ("approvals to Telegram, notifications to Slack"), per-project settings and an audit log.
- **v3:** Hosted MCP server with webhooks, sign-in and team use ("ask whoever is on call").
