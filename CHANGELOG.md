# Changelog

## [Unreleased]

### Added
- Multi-session diagnostics (`diagnose` / alias `benh`, `--window 5h|7d|all`, `--tu`, `--den`): detects overlapping parallel conversations, ranks quota culprits, classifies root causes (`bloated C₀`, `cache miss`, `long run`, `tool loop`), and estimates savings using realistic cap `C₀ ≤ max(3× baseline, 50k)` (works on day 1 in token mode even before recording `agy` samples).
- Post-command anomaly alert & saving tip (`review` / alias `sau-lenh`, and opt-in `--tip` flag on `statusline` / `log-quota` while preserving the strict 1-line default contract), gated by anti-nag thresholds (`≥ max(2.5× p50, p90)` and `≥ 3.0%` 5h quota or `≥ 2M` tokens; `< 5` command fallback `C₀ ≥ 200k` or `N ≥ 20`).
- Pure-number counters `maxToolStreak` and `systemErrors` in `src/antigravity.ts` (zero tool arguments or prompt contents stored).

### Changed
- Split into a dedicated **Antigravity CLI** repository (`quotacast-antigravity`), removing Claude Code plugin/hooks/commands and making Antigravity the sole default provider (no `--provider antigravity` flag needed).
- Preserved `~/.token-forecast`, `TOKEN_FORECAST_DIR`, `han-muc-antigravity.jsonl`, core forecast math (`src/forecast.ts`), dual Gemini+Claude API pricing table (`src/pricing.ts`), bilingual `en`/`vi` CLI, `[quotacast]` prefix, bench isolation, `docs:sync`, and **45 unit tests** (including the 0-network-code check in `test/security.test.ts`).

## [0.2.0] - 2026-12-15

### Added
- Local Antigravity CLI support (`--provider antigravity`: `log-quota`, `statusline`, `quota`, `bien-so`), reading local `transcript.jsonl` with **0 network calls** and isolated storage in `~/.token-forecast/han-muc-antigravity.jsonl`.
- Standardized bilingual CLI `--help` and error messages (`en` default, `vi` via config).
- `/tf setup-statusline` and `/tf remove-statusline` commands to manage Claude Code `statusLine` safely in `~/.claude/settings.json` (never overwrites other tools; resolves both `src/cli.ts` and compiled `dist/cli.js`).
- Benchmark session/quota isolation (`--bench`, `--gom-bench`, `QUOTACAST_BENCH=1`) and shared 3-branch asymmetric interval widening.
- Automated `docs:sync` check and expanded test coverage to **116 unit tests**.

### Changed
- Renamed legacy user-facing `[token-forecast]` display prefixes to `[quotacast]` while preserving `~/.token-forecast` and `TOKEN_FORECAST_DIR` for backwards compatibility.

### Fixed
- Handled expired Antigravity quota windows cleanly in `statusline` instead of reporting `all groups 0%`.

### Verified
- Antigravity blind evaluation (`Gemini Models`, after `8e7a61b`, 30/30 clean quota intervals with per-token-type weights): **95.5%** hit rate before running (22 `ok` commands, median width **11.0x**) and **80.0%** after step 3 (20 commands, median width **5.0x**).

## [0.1.0] - 2026-12-14

First prototype. Everything runs on your machine; nothing is sent over the network.

### Added
- Cost tables per project and per command from Claude Code history (read-only, de-duplicated).
- Forecast of each command as a range, with conversion to % of the 5-hour limit when enough data exists.
- Block-once prompt when the forecast's upper end exceeds what is left of the limit; resend to accept; `/tf dont-ask`.
- Status line with forecast, in-run updates, big-command warning, "remaining limit may not be enough" and low-battery notices.
- `[tf]` labels written by the agent; the tool records measured facts only and does not guess intent.
- `/tf` control commands, including `/tf overhead` (real cost of the tool itself).
- Interval widening from recent errors (did not reach its pre-set accuracy bar; see `docs/accuracy-log.md`).
- Claude Code plugin packaging (`.claude-plugin`, `hooks`, `commands`).
- Telemetry preview (`/tf telemetry show`). Nothing is sent.

### Fixed
- Commands run with `claude -p` (non-interactive) were not counted as commands.

### Known limits
- Forecast hit rate on new commands at send time is about 67% against an 80% target. See README.
- Not yet run on a real macOS or Linux machine.
