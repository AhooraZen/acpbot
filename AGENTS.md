# acpbot Agent Notes

## Cross-Repo Parity (`acpbot` <-> `codexbot`)
Sibling repo: `/home/ahoura/Projects/codexbot`.
Mirror shared fixes, formatting/UI updates, scripts, and version/release tooling to `codexbot` in the same task (or flag explicitly if intentionally skipped).

| Module / Area | Sync Rule | Notes |
|---|---|---|
| `src/telegram/**` | Mirror 1:1 | Formatter, `quote.ts` (no truncation on >4000 chars), rich dispatch/auto/media, `draft-streamer.ts`, `active-turns.ts`, `send-file.ts`, `typing.ts`. |
| `src/mcp/telegram-bridge.ts` | Mirror 1:1 | Keep bridge tool signatures and payload guards aligned. |
| `src/acp/turn-progress.ts` | Mirror 1:1 | Progress rendering, Option B collapsed `<details>` + nested inner `Thinking · Tools` in groups. |
| `src/acp/telegram-prompt.ts` | Mirror 1:1 | Telegram prompt/turn formatting helpers. |
| `src/handlers/permissions.ts` | Mirror 1:1 | Permission buttons, allow/deny flow, prompt auto-delete. |
| `src/utils/native-core.ts` | Mirror 1:1 | Resolves Rust `libbot_core.so` from repo/binary dir regardless of `cwd`. Both repos share `bot_core`. |
| `update.sh` / `update.ps1` | Mirror w/ naming | `codexbot` pulls `bot_core` binaries from `AhooraZen/acpbot` (`releases/latest/download`, fallback `bot-core-latest`) and calls `codexbot.sh`/`codexbot.ps1 restart`. |
| `install.sh` / `install.ps1` | Mirror w/ naming | PowerShell uses `[System.IO.Path]::GetTempPath()` and `[System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture -eq X64`. |
| Versioning / CHANGELOG | Mirror structure | `package.json`, `CHANGELOG.md`, `scripts/bump-version.ts`, `.githooks/pre-commit`, `.github/workflows/release.yml`. Keep launcher/binary naming repo-specific. |

## Do NOT Copy Blindly to `codexbot`
- Effort option ID: `codex-acp` uses its own `configOptions` schema (support both `reasoning_effort` and `thought_level`).
- Launchers & naming: `codexbot.sh` / `codexbot.ps1` (not `acpbot.sh` / `acpbot.ps1`).
- Antigravity-only metadata: no `gen_metadata` assumptions in `codexbot`; rely on `usage_update` + `~/.codex/sessions` rollout JSONL where available.
- Keep `codexbot`-specific commands/features (`/steer`, `/stop`, `/fork`, `/sessions`, `/compact`) intact when syncing `src/handlers/commands.ts` or `src/handlers/turn.ts`.

## Native Core <-> TS Fallback Parity (`libbot_core` <-> `src/`)
- Maintain strict **1:1 parity** between Rust `libbot_core` (`/home/ahoura/AiChatBot/crates/bot_core/`) and TypeScript fallback implementations in `src/telegram/utils/formatter/*` and `src/utils/native-core.ts`.
- Any change to formatter, button, Rich Message, sanitizer, splitter, Persian/RTL, card, redactor, token counter, or quote parser behavior MUST update both Rust and TS fallbacks in sync and pass `bun test tests/ts-rust-parity.test.ts` (testing both native `libbot_core.so` and forced `BOT_CORE_LIB=/nonexistent` TS fallback).

## Telegram Bot API Docs (Direct Official Fetch Only)
- For ANY Telegram Bot API / Rich Message spec, tag, attribute, button style, or length limit check, ALWAYS fetch official docs directly (`curl -sL https://core.telegram.org/bots/api`) — NEVER rely on web search summaries.

## Verification Before Done
- `bunx tsc --noEmit`
- `bun test` (includes `tests/ts-rust-parity.test.ts`)
- `bash -n acpbot.sh install.sh update.sh` (when scripts change)
- `bun run scripts/check-parity.ts` (when shared modules change)

## Release, Changelog & Lockfile Discipline
- **Always update `CHANGELOG.md`** with concise notes under the new version whenever committing user-facing features or fixes.
- **Always sync `bun.lock`** (`bun install`) whenever `package.json` dependencies or devDependencies change (CI runs `bun install --frozen-lockfile`).
- **Always check CI** (`gh run list --limit 3`) after pushing to verify `.github/workflows/ci.yml` passes green.
