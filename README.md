# acpbot

[نسخه فارسی](README.fa.md)

Telegram frontend for Google Antigravity CLI (`agy acp --stdio`) over ACP (Agent Client Protocol). It uses Bun, grammY, SQLite (`bun:sqlite`), and Telegram Bot API 10.4 Rich Messages so you can run Antigravity sessions, approve tool calls, send files, and stream replies directly from Telegram.

## Requirements

- Bun 1.5.0 or newer (`engines.bun` in `package.json`)
- Google Antigravity CLI (`agy`) installed and authenticated, available on `PATH` or pointed to by `AGY_BIN`
- A Telegram bot token from `@BotFather`
- One or more numeric Telegram user IDs for `ALLOWED_USER_IDS`
- Optional: a systemd user session for `./acpbot.sh` (falls back to `setsid` if systemd is unavailable)
- Optional: a local HTTP/SOCKS proxy if Telegram or Antigravity traffic needs routing
- Optional: `libbot_core.so` in `bin/` (or via `BOT_CORE_LIB`); the bot falls back to TypeScript formatters when it is absent
- Optional: `@fikrilal/agy-auth` (`bun add -g @fikrilal/agy-auth`) for `/account` multi-account switching and OAuth login

## Installation

1. Install dependencies:
   ```bash
   bun install
   ```
2. Copy the example environment file and fill in your values:
   ```bash
   cp .env.example .env
   ```
   Set at least `TELEGRAM_BOT_TOKEN` and `ALLOWED_USER_IDS`.
3. Start the bot:
   ```bash
   bun run start
   ```
   Use `bun run dev` for watch mode during development.

## Running as a daemon

`acpbot.sh` manages the bot in the background. When `systemd-run --user` is available, it creates a transient `acpbot.service` user unit with `Restart=on-failure` and `RestartSec=3`. Otherwise it starts the process with `setsid` and tracks the PID in `data/acpbot.pid`. Logs go to `acpbot.log`.

```bash
./acpbot.sh start
./acpbot.sh stop
./acpbot.sh restart
./acpbot.sh status
./acpbot.sh logs 100
```

`acpbot.sh` forwards `ALL_PROXY`, `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY` (upper or lower case) when set in your shell environment, and leaves them unset otherwise so `.env` values or direct connections are not overridden.

## Configuration

`src/config.ts` validates required settings with Zod on startup. Other optional variables are read by `src/acp/sessions.ts`, `src/utils/native-core.ts`, and `acpbot.sh`.

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | Yes | None | Bot token from `@BotFather`. |
| `ALLOWED_USER_IDS` | Yes | None | Comma-separated numeric Telegram user IDs allowed to use the bot. |
| `TELEGRAM_API_ROOT` | No | `https://api.telegram.org` | Telegram Bot API base URL (change if you run a local Bot API server). |
| `DEFAULT_CWD` | No | `~/Projects` (or `~`) | Initial workspace directory for new chats; falls back to home directory if `~/Projects` does not exist. |
| `AGY_BIN` | No | `agy` | Path or binary name for the Antigravity CLI. |
| `AGY_AUTH_BIN` | No | `agy-auth` | Path or binary name for optional `@fikrilal/agy-auth` CLI used by `/account`. |
| `ACP_SKIP_PERMISSIONS` | No | `false` | Skip interactive permission prompts when set to `true`. |
| `ACP_SANDBOX` | No | `false` | Run Antigravity ACP in sandbox mode when set to `true`. |
| `ACP_LOG_FILE` | No | Unset | Optional log file path passed to the ACP client. |
| `ACP_PROXY_URL` | No | Unset | Optional proxy URL passed to ACP and quota requests. |
| `DATA_DIR` | No | `./data` | Directory for SQLite state (`acpbot.db`) and PID files. |
| `BOT_CORE_LIB` | No | Unset | Explicit path to `libbot_core.so` (or platform equivalent). |
| `AGY_APP_DATA_DIR` | No | Unset | Override for the local Antigravity CLI data directory used in session discovery. |
| `ALL_PROXY`, `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` | No | Unset | Optional proxy variables forwarded by `acpbot.sh` when set in the shell environment (or loaded from `.env` by Bun). |

## Slash commands

| Command | Description |
| --- | --- |
| `/start`, `/help` | Show the session dashboard, controls, and command summary. |
| `/status` | Show active session state, workspace, model, and context usage. |
| `/usage` | Show account quota pools (5-hour and weekly) with progress bars and reset timers. |
| `/account`, `/accounts`, `/acc` | Switch & manage Antigravity accounts via optional `@fikrilal/agy-auth` (rotate, quota comparison, OAuth login, aliases, status, clean, import/export). |
| `/new [cwd]` | Start a fresh session, optionally in a different existing directory. |
| `/sessions [page\|query]` | Browse, search, and resume CLI-shared Antigravity sessions. |
| `/resume <id-prefix>` | Resume a session by ID prefix. |
| `/fork` | Fork the current session. |
| `/model` | Switch the active model via inline buttons. |
| `/effort` | Switch thinking level. |
| `/mode` | Switch execution mode. |
| `/cwd [path]`, `/cd [path]` | Show or change the workspace directory. |
| `/add_dir <path>` | Add an extra accessible directory to the workspace. |
| `/dirs [clear]` | List or clear extra workspace directories. |
| `/ls [subpath]` | Browse files in the workspace. |
| `/send <path> [caption]` | Send a local file from the workspace to Telegram. |
| `/env` | Inspect active tier, MCP servers, installed plugins, and runtime config. |
| `/commands [page]` | List Antigravity slash commands and skills. |
| `/stop` | Cancel the active turn immediately. |

Any other `/slash` command (such as `/compact`, `/plan`, or `/goal`) is forwarded straight to Antigravity ACP.

## How it behaves

### Streaming and stop handling

In private chats, replies stream live via `sendRichMessageDraft` with `<tg-thinking>` and a 1-second elapsed timer, then fall back to `sendMessageDraft` if the rich draft API is unavailable. Aborting avoids sending empty draft text so Telegram does not get stuck on a "Thinking..." state.

`/stop`, `/status`, `/usage`, permission button presses, and album batching run in pre-sequentialize middleware so they respond right away even while a turn is running. Telegram's native draft stop button (`stopped_message_generation`) also cancels the active turn. Turns and setting menus are sequentialized per chat and forum topic.

### Rich Messages and formatting

The bot uses Bot API 10.4 `sendRichMessage` and `editMessageText` with `rich_message` (wrapped internally as `editRichMessage`). `src/telegram/utils/rich-auto.ts` promotes plain-text structures such as summaries, callouts, key-value blocks, and section headings into `<aside>`, tables, blockquotes, and `###` headings while leaving code blocks, inline code, URLs, LaTeX math, JSON payloads, stack traces, and existing markup alone.

If `libbot_core.so` is present in `bin/` (or set via `BOT_CORE_LIB`), `src/utils/native-core.ts` uses it; otherwise pure TypeScript formatters handle everything automatically.

### Context limit and response footer

Antigravity auto-compacts at a 512k context window, so acpbot tracks and renders context usage against `512k` rather than `1M`. Wherever context usage appears, it shows both the absolute count and the percentage, for example `52.2k/512k (10.2%)`.

Completed agent replies include a small footer at the bottom of the final message chunk with the model name, token count, and context usage (`used/512k` and percentage). Multi-chunk replies keep the footer on the last chunk only so it does not repeat.

### Permissions and question cards

ACP `session/request_permission` requests appear as Telegram inline button cards styled by action (`allow once`, `always allow`, `reject`/`deny`) with a 5-minute TTL. Argument previews pass through `redactSensitiveSecrets` before display.

Agent questions appear as interactive cards with single-select buttons, multi-select toggles, and custom text input (15-minute TTL).

### Media and albums

Incoming photos, videos, animations, audio, voice notes, and documents are saved under `<cwd>/.acpbot-uploads/` and forwarded to ACP. Text documents up to 512 KiB can be inlined, inline media is capped at 15 MiB, and downloads are capped at 20 MiB on the standard Telegram API or 200 MiB on a local Bot API root.

Items sharing a `media_group_id` are buffered for 650 ms (up to 10 items per album) so an entire album triggers one ACP prompt.

### Access control and storage

Every message, callback query, and draft-stop update is checked against `ALLOWED_USER_IDS`; unauthorized callers get rejected before hitting session handlers.

Chat-to-session mappings, workspace directories, additional directories, model, mode, thinking level, and titles persist in SQLite (`data/acpbot.db` via `bun:sqlite`). Session browsing merges live ACP state with local Antigravity session history.

## MCP bridge tools

acpbot runs a loopback HTTP MCP server bound to `127.0.0.1` on an ephemeral port with a random per-process secret token in the path. Antigravity ACP receives this server automatically so the agent can call back into the active chat.

| Tool | Purpose |
| --- | --- |
| `telegram_send_file` | Send a local file (photo, animation, video, voice, audio, or document) with optional caption, filename override, and spoiler flag. |
| `telegram_send_media_group` | Send 2 to 10 local files together as a Telegram album. |
| `telegram_send_rich_message` | Send a Bot API 10.4 Rich Message using `markdown`, `html`, or direct `blocks` JSON, with optional `is_rtl` and `no_collapse`. |
| `antigravity_get_usage` | Fetch live Antigravity quota usage (5-hour and weekly remaining percentages plus reset times). |

## Project layout

```text
acpbot/
  acpbot.sh                  Daemon launcher (systemd user unit or setsid)
  .env.example               Safe environment variable template
  package.json               Scripts and dependencies
  src/
    index.ts                 Entrypoint, config load, runner, graceful shutdown
    bot.ts                   grammY bot setup and middleware ordering
    config.ts                Zod environment validation
    store.ts                 SQLite session and preference store
    acp/                     ACP stdio client, env, session discovery, types, usage
    handlers/                Commands, turns, permissions, questions, media, albums
    mcp/                     Loopback HTTP MCP bridge (telegram-bridge.ts)
    telegram/                Rich dispatch, draft streaming, formatters, file sending
    utils/                   Bounded cache, media guard, native FFI, secret redactor
  tests/                     Bun unit and regression tests
  bin/                       Optional compiled libbot_core.so (gitignored)
```

## Development and tests

Run the full test suite and typechecker with Bun:

```bash
bun test
bun run typecheck
```

`bun run test` executes `bun test --timeout 30000`. The test files in `tests/` cover the ACP client, formatters, rich-auto upgrades, live turn progress, question cards, media ingress, session discovery and model selection, Telegram MCP bridge, usage/env parsing, and regression checks.

## License

Proprietary / All Rights Reserved (source-available for viewing only). No copying, modification, distribution, or commercial use is allowed without prior written permission. See [LICENSE](LICENSE).
