# quotacast-antigravity

> **100% local. Zero network code.** Everything runs on your machine — prompts, code, and outputs are never stored or sent anywhere. There are **0 lines of network code in `src/`**, verified automatically by [test/security.test.ts](test/security.test.ts#L12-L17) on every `npm test` run.

Know roughly how much of your Antigravity 5-hour quota limit a command will use **before** it runs, and monitor burn rate and in-run growth from local history. Early prototype (**v0.2**) — forecasts are honest ranges, not exact prices ([accuracy numbers](#accuracy-real-numbers)). · [Tiếng Việt](README.vi.md)

## Quick Start (< 1 minute)

Requires **Node.js 22.18+** (runs straight from TypeScript source — no build step, zero runtime dependencies). `quotacast-antigravity` never invokes `agy` or makes network calls; you pipe `agy usage --json` yourself.

1. **Record a quota sample** (pipe `agy usage --json` into `stdin`):

```bash
agy usage --json | node src/cli.ts log-quota
```

2. **Check the 1-line status & next-task forecast:**

```bash
node src/cli.ts statusline
```

3. **View detailed quota by model group** (`Gemini Models`, `Claude and GPT models`):

```bash
node src/cli.ts quota
```

4. **Diagnose heavy / parallel sessions immediately** (works on minute 1 even before recording any `agy` samples):

```bash
node src/cli.ts diagnose
node src/cli.ts review
```

## What it does

- **Forecast before running (Phase 1).** Uses the current conversation context (`C₀`) and your own past Antigravity commands to output a range of 5-hour limit `%` (e.g. `next ~1.2–9.5% · left after ~56–65%`). Always a range, never a fake single number.
- **In-run updates & bloat detection (Phase 2).** Once a command reaches step 2+, updates the range using the real context growth (`Δ`) and output tokens (`o`), and flags tasks growing beyond the initial upper bound (`⚠ growing`).
- **Multi-session diagnostics (`diagnose` / `benh`).** Scans all local conversations in the current 5-hour window (automatically falling back to the last 7 days if 5h is empty), detects overlapping parallel sessions, ranks the biggest quota burners, pinpoints root causes (`bloated C₀`, `cache miss`, `long run`, `tool loop`), and estimates how much quota/tokens splitting earlier (`C₀ ≤ max(3× baseline, 50k)`) would save.
- **Post-command anomaly alerts (`review` / `--tip`).** Checks the latest completed command against your own median/p90 with anti-nag floors (`≥ 3%` 5h quota or `≥ 2M` tokens); stays silent on normal commands and prints 1 actionable tip line on spikes (`statusline --tip` / `log-quota --tip`).
- **Burn rate & token reports.** `node src/cli.ts du-an`, `lenh <id>`, and `mo-hinh` print per-conversation burn rate (tokens/day, tokens/min, median & p10–p90 per command) and public API USD estimates (unknown models show `?`/`+`, never guessed).
- **Automatic token-to-`%` calibration.** Until 30 clean quota intervals are recorded, the status line shows `(rough)` (simple `%` per million tokens); once 30 clean intervals accumulate, it automatically switches to learning separate weights for each of the 4 token types. Similarly, `(little data)` is shown until 30 real commands are available.

## What it stores, and what it reads

Everything stays in `~/.token-forecast` on your machine (override via `TOKEN_FORECAST_DIR` or `--kho <path>`). Quota samples are stored in `~/.token-forecast/han-muc-antigravity.jsonl`.

| Stored on your machine | Never stored, printed or sent |
|---|---|
| Numbers (tokens, costs, steps, timings) | Your prompts |
| Conversation / command pointers & numeric digests | The model's answers |
| Quota samples (% used and reset times per model group) | Your code and tool outputs |
| Local config (`cau-hinh.json`: language, thresholds) | Credentials, emails, API keys (never read) |

- **Local history files are read-only.** The tool only reads Antigravity `transcript.jsonl` files under `~/.gemini/antigravity/brain/<conversation-id>/.system_generated/logs/transcript.jsonl` (override via `ANTIGRAVITY_BRAIN_DIR` or `--dir <path>`). It never reads `transcript_full.jsonl` and never edits, moves, or deletes any log.
- **Nothing is sent over the network.** `quotacast-antigravity` contains **0 lines of network code**.

## Commands

Run `node src/cli.ts <command>` (or `node dist/cli.js <command>` after `npm run build`).

| Command | Does |
|---|---|
| `du-an` *(default)* | Burn rate & token cost table by conversation |
| `lenh <id>` | Per-command breakdown and burn rate for one conversation |
| `mo-hinh` | Full token totals by model, for cross-checking |
| `log-quota` *(alias: `ghi-han-muc`)* | Read `agy usage --json` from `stdin`, save sample, print 1-line status (add `--tip` for post-command alert) |
| `statusline` | Print 1-line quota & next-task / in-run forecast (`--conversation`, `--prompt`, `--tip`) |
| `diagnose` *(alias: `benh`)* | Rank parallel sessions, root causes & estimated savings (`--window 5h\|7d\|all`, `--tu`, `--den`) |
| `review` *(alias: `sau-lenh`)* | Check the most recent completed command for abnormal burn + 1-line saving tip |
| `quota` *(alias: `han-muc`)* | Detailed 5-hour & weekly quota by model group |
| `bien-so` | Walk-forward evaluation on new commands (`--tu`, `--den`, `--gom-bench`) |
| `hoc` | Scan local history and save numeric session digests to store |
| `config [k=v]` *(alias: `cau-hinh`)* | View or update settings, e.g. `language=vi`, `big-command=0.25`, `save-text=off` |

Benchmark sessions can be excluded from real history with `--bench`, `QUOTACAST_BENCH=1`, a `.quotacast-bench` marker file in the conversation directory, or standard `bench-*` directory names.

## Accuracy: real numbers

One user (the author), one Windows machine, blind walk-forward evaluation after `8e7a61b` (2026-12-15) with benchmark data excluded.

"Hit" means the real cost fell inside the forecast range. Target: about 80%.

**Antigravity (`Gemini Models`):** **30/30** clean quota intervals collected (automatically switched from rough conversion to separate weights for each of the 4 token types), with the core forecast formula kept unchanged.

| Test (Antigravity — `Gemini Models`) | Commands | Hit | Typical width (upper / lower) |
|---|---|---|---|
| Before running (`ok` commands; 0.0% below, 4.5% above) | 22 | **95.5%** | 11.0x |
| Before running (commands with ≥ 3 steps) | 20 | **95.0%** | 9.1x |
| After the 3rd step of the run (5.0% below, 15.0% above) | 20 | **80.0%** | 5.0x |

Bloat warnings triggered on **0 / 22** commands during this evaluation.

## Known limits

- Measured on one person's usage on Windows (`Gemini Models` group). Other models, habits, and the `Claude and GPT models` group may need their own calibration samples.
- CLI-only for now (no dedicated IDE status bar plugin UI).
- Dollar figures are public API reference prices, **not** what your subscription plan charges; models without public prices show `?`/`+` while `%` forecasting works directly on tokens.
- macOS and Linux path handling is unit-tested, but not yet verified on a real macOS or Linux machine.

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
```

Tests use made-up sample data only, never real history. See [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), and [CHANGELOG.md](CHANGELOG.md).

## License

Licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE).
