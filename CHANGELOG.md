# Changelog

All notable changes to **acpbot** are documented here.
Versioning starts at `1.3.0` and bumps patch on each commit (`1.3.1`, `1.3.2`, ...).

## [Unreleased]

### Fixed
- **Telegram `429 retry_after` handling for Rich Messages & group status cooldown**:
  - Tracked per-chat rate-limit cooldowns in `src/telegram/utils/rich-dispatch.ts` (`parseRetryAfterMs`, `isRateLimitError`, `recordChatRateLimit`, `getChatRateLimitRemainingMs`, `clearChatRateLimit`) whenever `sendRichMessage` or `editRichMessage` receives HTTP `429`.
  - Added opt-in `retryOnRateLimit` (waits out `retry_after` with a short buffer and retries without falling back to `sendMessage`, preserving the default immediate-throw invariant) and `skipIfRateLimited` for ephemeral status edits.
  - Updated `src/handlers/turn.ts` so `maybeUpdateGroupStatus` and `flushOrEditPartial` skip/reschedule edits during active chat cooldowns, while final turn replies, completion cards, final edits, and error cards opt into `retryOnRateLimit: true`.
  - Added unit tests in `tests/rich-dispatch-rate-limit.test.ts`.

### Changed
- Brought TypeScript fallback implementations in `src/telegram/utils/formatter/{rich-markdown,code-parser,cards}.ts` and `src/utils/native-core.ts` to 1:1 parity with Rust `libbot_core` (`AiChatBot/crates/bot_core/`), including URL/button validation, `copy_text` `1-256` code-point and `callback_data` `1-64` UTF-8 byte limits, `type="disabled"`, reasoning-tag stripping, byte-level token counting, HTML/markdown repair, splitter, cards, and quote parsing.
- Expanded `tests/ts-rust-parity.test.ts` (13 tests, 85 expects) covering all parity helpers and Bot API 10.5 edge cases, and documented parity + direct official Telegram Bot API fetch rules in `AGENTS.md`.

## [1.3.22] - 2026-12-30

### Fixed
- **Copy button disabled/truncated fixes (`/account` login & `/undo`)**:
  - Real Google OAuth URLs (`~714` chars) exceeded Telegram's `256`-char `CopyTextButton` limit, causing `libbot_core.so` to turn `⌘ Copy URL` into a disabled button (`type="disabled"`). `buildAccountLoginView` now renders long URLs inside a collapsible one-tap-copy code block (`<details><summary>⌘ Copy Sign-In URL</summary>`) while keeping the `Open Google Sign-In` and `✗ Cancel` buttons active. Short URLs (`<=250` code points) keep the `copy_text` button.
  - Switched `renderSingleTgButton` attribute escaping to `escapeBtnAttr` (`&`, `<`, `>`, `"`) so quotes inside `copy_text` (or `url`/`data`) never break/truncate the HTML attribute without double-encoding newlines.
  - Added Unicode code-point-safe `clipCopyText()` in `/undo` (`sessions-undo.ts` & `callbacks.ts`) so slicing at `250` code points never splits emoji surrogate pairs.

## [1.3.21] - 2026-12-29

### Changed
- **Bot API 10.5 guidance in model prompt & MCP tool**: updated `src/acp/telegram-prompt.ts` and `telegram_send_rich_message` description in `src/mcp/telegram-bridge.ts` to document flowing `<p><tg-button>` chips (`RichTextButton`), `<tg-button-row align="...">`, `style="link"` (`callback_data` only), `type="disabled"`, and `<table bordered striped compact>`.

## [1.3.20] - 2026-12-29

### Changed
- **Compact Bot API 10.5 flowing chip menus (`RichTextButton` + `style="link"`)**:
  - Switched `/account` (hub, quotas, manage, detail, status, settings), `/status`, `/usage`, and `/env` from tall 2-column stacked `<tg-button-row>` blocks to native flowing `<p><tg-button>` chips that wrap naturally to exact screen width (no clipping AND dramatically shorter menus), paired with centered borderless `style="link"` navigation rows (`↻ Refresh`, `← Main Menu`, `← Accounts`, `← Back`).

## [1.3.19] - 2026-12-29

### Performance
- **Instant `/account`, `/usage`, `/env`, `/sessions`, and `/context` commands**:
  - Upgraded `fetchAgyUsage` (60s fresh / 10m SWR), `fetchAgyEnvironment` (5m fresh / 30m SWR), and `AcpClient.listSessions` (45s fresh / 3m SWR) to stale-while-revalidate caches with in-flight deduplication.
  - Added instant 2-phase rendering on `/account` (33ms `--no-usage --no-sync` local render + silent in-place edit when live quotas arrive), SWR caches for account list/quotas/settings, zero-fetch navigation on `acc:home`/`acc:manage`/`acc:dt`, and explicit refresh callbacks (`menu:usage:refresh`, `menu:env:refresh`, `acc:usage:refresh`).
  - Added fast-command bypass in `src/bot.ts` for `/context`, `/ctx`, `/env`, and bare `/account` so read-only menus never queue behind active turns.
  - Added non-blocking startup cache prewarm (`warmAgyCaches` + `warmAgyAuthCaches`) in `src/index.ts`.

## [1.3.18] - 2026-12-29

### Fixed
- **`/account` Google OAuth login (`--agy` discovery bug)**: resolved bare `AGY_BIN=agy` to an absolute executable path via `resolveAgyBinPath()` before passing `--agy` and set `AGY_AUTH_AGY_PATH` + enriched `PATH` (`~/.local/bin`, `~/.bun/bin`) in `buildAgyAuthEnv()`. Previously passing literal `--agy agy` failed `agy-auth`'s OAuth client discovery (`could not discover the Antigravity OAuth client`).
- **Accurate `rotate`, `add`, and active-account `switch` handling**:
  - `↻ Best Quota` (`acc:rot`) now respects `rotated: false` (`active_healthy`), skips unnecessary ACP restarts, and offers a `↻ Force Rotate` (`acc:rotf`) button.
  - `Save Active` (`acc:add`) distinguishes newly saved vs already-saved snapshot refresh.
  - Tapping the already-active account (`✓ #1`) no longer triggers a redundant switch or ACP restart.

## [1.3.17] - 2026-12-29

### Fixed
- **`/account` interactive login & `/cancel` in groups**:
  - Allowed `/cancel` to reach `tryCaptureAccountInput()` in `src/handlers/commands.ts` (previously swallowed as a slash command before reaching the account input broker).
  - Exported `hasPendingAccountInput()` and wired it in `src/bot.ts` group middleware so users with an active OAuth login / alias / import prompt can paste the code (or `/cancel`) directly in groups without needing to reply to the card or add a trigger word.

## [1.3.16] - 2026-12-29

### Fixed
- **`/account` misleading `expired ⚠︎` status**: `agy-auth` marks cached 1-hour OAuth access tokens as `expired: true` even when the refresh token is valid and auto-refreshes on use. Replaced scary `Expiry: expired ⚠︎` labels with accurate state (`● Active` / `↻ Standby` / `↻ auto-refreshes` / `↻ refreshes on switch`), reserving `needs sign-in ⚠︎` strictly for accounts without a refresh token or snapshot.
- **Clearer `/account` button labels**: renamed ambiguous/jargon buttons across all `/account` screens (`+ Sign In`, `Save Active`, `↻ Best Quota`, `⇄ Last Used`, `All Quotas`, `Edit / Remove`, `Health & Paths`, `Settings`, `Clean Backups`, `Rebuild Index`, `Import JSON`, `Delete Account`, `✓ #1`/`⇄ #2` switch cues, `← Main Menu`) while keeping balanced mobile 2-column rows.

## [1.3.15] - 2026-12-29

### Changed
- **Mobile-first Rich Message button layouts & Bot API 10.4 button upgrades**:
  - Added smart mobile row auto-packing (`packButtonsForMobile`), `<tg-button-row align="left|center|right">`, `<tg-button type="disabled">`, `<tg-button style="link">`, `icon-custom-emoji-id`, and `renderInlineButtons()` (`<p><tg-button>`) in `src/handlers/commands/shared.ts`.
  - Redesigned `/account`, `/status`, `/usage`, `/env`, `/context`, `/model`, `/effort`, and `/undo` button grids into spacious 2-column / 3-short-column mobile layouts (no clipped 4–5 button rows, no color-emoji leaks in button labels, compact `<table bordered striped compact>` on `/account`, native `disabled` page indicator pills).
  - Updated `src/telegram/utils/formatter/code-parser.ts` (strip RichMessageButton-only `style: "link"` on standard `InlineKeyboardButton` fallback) and `rich-markdown.ts` (clean empty `<p></p>` shells when stripping inline buttons).

## [1.3.14] - 2026-12-29

### Added
- Interactive optional multi-account (`@fikrilal/agy-auth`) setup in `install.sh` and `update.sh` (Linux/macOS): prompts `y/N` (or `--with-agy-auth` / `--no-agy-auth`), checks prerequisites (`agy`, `bun`, `node` >= 18, `agy-auth`), installs `@fikrilal/agy-auth` on confirmation, and automatically links the bundled native Go binary into `~/.local/bin/agy-auth` when Node.js is absent.
- Documented optional `AGY_AUTH_BIN` in `.env.example`.

## [1.3.13] - 2026-12-29

### Added
- **Multi-account management (`/account`, `/accounts`, `/acc`)**: integrated `@fikrilal/agy-auth` with a Bot API 10.4 Rich Message account hub, 1-tap switch with safe ACP auto-restart, rotate/prev, all-account quota comparison, interactive Google OAuth login (scoped to caller), alias management, status & redacted storage paths, clean/purge maintenance, live-interval config, and import/export (`src/acp/agy-auth.ts`, `src/handlers/commands/account-views.ts`). Optional `AGY_AUTH_BIN` env var added.

## [1.3.12] - 2026-12-28

### Added
- **Persistent custom group triggers (`telegram_set_group_trigger`)**: added SQLite `bot_settings` table in `src/store.ts` with `getGroupTriggers` / `setGroupTriggers`, dynamic `matchAndStripPrefixTrigger()` + `normalizeTriggerPhrases()` in `src/bot.ts`, and `telegram_set_group_trigger` MCP tool so users can view, change, or reset group trigger words naturally (per-group or global, persisted across restarts).

## [1.3.11] - 2026-12-27

### Changed
- **Skip duplicate self-bot reply dumps**: `formatReplyContextPrefix()` in `src/telegram/utils/quote.ts` skips the full `> [Replying to message]` prefix when replying directly to this bot's own message (already in session history). Explicit partial quotes and replies to other bots/users remain included.

## [1.3.10] - 2026-12-27

### Changed
- **Draft streamer & status cards**: strip `<tg-thinking>` tags from inline labels and `stripHtmlAndNewlinesForStatus`, render live PV tools via `renderToolStatusTable` with `maxRows`, guard `pushDelta` with `!isPrivateChat`, expand `tests/pv-rich-perf.test.ts`, update Bun requirement docs to `1.5.0`, and commit channel `assets/`.

## [1.3.9] - 2026-12-27

### Fixed
- **Group `Previous output` formatting & final cleanup**: added `sanitizePreviousOutput()` in `src/acp/turn-progress.ts` to strip `<tg-thinking>` / `<tg-button-row>` and convert `<aside>`/`<cite>`/`<footer>` to clean Markdown blockquote/italic text (no more raw or escaped tags inside `<details>`). `buildTurnResponseMarkdown()` in `src/handlers/turn.ts` now drops `Previous output` completely once the final response completes (kept for mid-work/running, `/stop`, `/steer`, and question handoff cards).

## [1.3.8] - 2026-12-26

### Changed
- **Permission prompt auto-delete after 5s**: on every outcome (allow, deny, cancel, timeout), permission prompts now show the decision footer with `deleting in 5s` (buttons removed) and delete themselves after `5s` (`PERMISSION_DELETE_DELAY_MS`).

## [1.3.7] - 2026-12-26

### Changed
- **Modularized `src/handlers/commands.ts`** (`2,783` → `496` LOC) with zero behavior change: extracted `shared.ts`, `model-views.ts`, `info-views.ts`, `sessions-undo.ts`, `turn-actions.ts`, and `callbacks.ts` under `src/handlers/commands/`. All public exports and external imports preserved verbatim.

## [1.3.5] - 2026-12-26

### Fixed
- **CI lockfile sync**: updated `bun.lock` to match `@types/bun@^1.5.0` so `bun install --frozen-lockfile` passes in GitHub Actions.
- **Audit wave (`f74036a`)**: async permission rejection handling + guarded `respondPermission`, bounded caches (`sessionCache`, `sessionPageCache`, `undoPromptCache`, `modelOptionCache`, `QuestionBroker` scopes), active-turn guard + atomic transcript rewrite on `/undo`, `gen_metadata` pagination past `LIMIT 40` + `contextUsageCache` step/checkpoint validation, `15s` timeout on post-compact probe + accurate fallback wording, `findEffortOption()` / `!effortOpt` guard matching `codexbot`, `threadId`-scoped forum turns, `QuestionBroker` `chat.id` check, proxy credential redaction + MCP `timingSafeEqual`/`Host`/`Origin`/`args.blocks` redaction, `fetchPublicUrl` `redirect: "manual"`, `os.homedir()` defaults, `umask 077`, fail-closed `SHA256SUMS` verification, pinned `actions/checkout` SHA, `.github/workflows/ci.yml`, and `scripts/check-parity.ts`.

## [1.3.3] - 2026-12-26

### Fixed
- **`native-core.ts` resolution (`f07e0a9`)**: resolve `libbot_core` from `REPO_ROOT` (`import.meta.dir`) before `process.cwd()`, order library names by platform, remove hardcoded sibling path fallback, and log `dlopen` failures.

## [1.3.1] - 2026-12-26

### Fixed
- **PowerShell cross-platform fixes (`d09f4a0`)**: use `[System.IO.Path]::GetTempPath()` and `[RuntimeInformation]::OSArchitecture -eq X64` in `install.ps1` and `update.ps1` (verified in `pwsh 7.4.6`).

## [1.3.0] - 2026-12-26

### Added
- **On-demand context re-measurement (`/context`, `/ctx`)**: reads exact token telemetry directly from Antigravity's read-only SQLite `gen_metadata` table (`inputTokens + cacheReadTokens`) with zero turns spent (`48d3bd2`).
- **Exact post-compact probe with auto-rewind**: `/compact` and the `Exact Probe` button measure exact post-compact context via `usage_update`, cancel immediately to avoid output tokens, wipe the probe step via `truncateSessionToStep()`, and resume the same session ID (`f6294f7`).
- **Fast cross-platform updater (`update.sh` / `update.ps1`)**: locates existing checkout via script dir, `$PWD`, active systemd unit/process cwd, and shallow common dirs; runs `git pull --ff-only`; updates verified `libbot_core` binary from latest release; prompts before restarting.
- **Versioning & release automation**: `scripts/bump-version.ts`, `.githooks/pre-commit`, and `.github/workflows/release.yml` bundling `libbot_core` binaries + `SHA256SUMS` + changelog notes on every `v*` tag.
- **Interactive `/undo` with real in-place rewind**: 5 prompts/page table, vertical buttons, color hierarchy, SQLite `steps` + `transcript*.jsonl` truncation (`b53a3ef`, `a6515e3`, `9651e7d`).
- **Bypass (No Ask) mode**: virtual `bypass` execution mode that auto-approves permission requests (`eb9e1e1`).
- **Group collapsed details UX**: wraps full reply, footer, and nested Thinking/Tools block inside collapsed `<details>` on groups while keeping live status + Stop visible (`244fe1a`, `329c5e8`).
- **Permission prompt auto-delete**: deletes allow/deny prompt card after user action with toast feedback (`b68038f`).
- **Installers & Windows daemon**: polished `install.sh`, `install.ps1`, and `acpbot.ps1` with optional verified Rust `bot_core` download (`71cf815`, `da261a3`, `342271d`, `7badddf`).
- **Model search & effort validation**: `/model <query>` smart matching and `/effort <level>` validation with clickable valid buttons (`8397219`).

### Fixed
- **Reply truncation**: raised `MAX_REPLY_SNIPPET_CHARS` from `1,500` to `32,768` so long replied messages and tables reach the model intact (`85b1bb8`).
- **systemd `PATH` missing `agy`**: `acpbot.sh` now always includes `$HOME/.local/bin`, `$HOME/.bun/bin`, and `$HOME/.cargo/bin` so restarts via `systemd-run` or cron never fail with `Executable not found in $PATH: "agy"`.
- **TS/Rust formatter parity**: synced pure-TS fallback with native Rust `bot_core` (`1cf54ed`).
- **MCP rich dispatch**: forwarded `skipEntityDetection` on markdown/edit paths and normalized `==highlight==` inside HTML `<aside>`/`<footer>` (`71cf815`).

## [0.1.0] - 2026-12-25

- Initial public release with Telegram Bot API 10.4 rich streaming, ACP session lifecycle, group auth/trigger handling, `/steer`, `/stop` snapshot flush, and optional native Rust `bot_core` FFI.
