# Changelog

All notable changes to **acpbot** are documented here.
Versioning starts at `1.3.0` and bumps patch on each commit (`1.3.1`, `1.3.2`, ...).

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
