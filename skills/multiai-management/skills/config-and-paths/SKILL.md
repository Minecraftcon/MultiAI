---
name: config-and-paths
description: Reference for where MultiAI stores models.yaml, config.ini, scripts.yaml, API keys, shadow_git tracking, and Termux paths.
---

# MultiAI Config Locations & Storage

## User Config Directory (`~/.MultiAI/`)
- **Linux desktop:** `/home/<user>/.MultiAI/`
- **Android Termux:** `/data/data/com.termux/files/home/.MultiAI/`

Inside `~/.MultiAI/`:
- `models.yaml` — Active provider & model catalog (auto-copied from repo `models.yaml` on first run if missing).
- `config.ini` — Server, Agent, Tools, Search, UI, and Mobile settings (`Port`, `Host`, `StreamResponse`, `StreamReasoning`, `SmoothReasoning`, `SystemPreset`, `UIStyle`, etc.).
- `scripts.yaml` — Ordered `pre_start` and `post_start` lifecycle scripts.
- `scripts/` — Auto-discovered drop-in `.sh`, `.py`, `.js`, `.mjs` scripts.
- `shadow_git/` — Model-only file change tracking (`manifest.json` + `baseline/` per workspace, keyed by `actor: "model"`, `chatId`, and `modelHash`).
- `chat/` — Saved chat sessions and per-chat `scratch/` / `artifacts/`.

## API Keys
- Stored as `export <ENV_VAR>="..."` in `~/.bashrc` (matching `api_key_env` in `models.yaml`, e.g. `GEMINI_API_KEY`, `NVIDIA_NIM_API_KEY`, `HMS_API_KEY`, `DEEPSEEK_API_KEY`).
- After editing `~/.bashrc`, run `source ~/.bashrc` before starting MultiAI.

## Syncing Termux via ADB
When the phone is connected via USB debugging (`adb devices`), Termux files live under `/data/data/com.termux/files/home` and can be accessed via `adb shell "run-as com.termux ..."`.
