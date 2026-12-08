---
name: lifecycle-scripts
description: How to configure pre_start and post_start lifecycle scripts in ~/.MultiAI/scripts.yaml and ~/.MultiAI/scripts/.
---

# Pre/Post Start Lifecycle Scripts

MultiAI runs lifecycle scripts via `src/core/scripts_runner.js`, invoked in `src/index.js`:
- `pre_start` — runs **before** `server.listen(...)` binds the port.
- `post_start` — runs **after** the HTTP/WebSocket server is listening.

## `~/.MultiAI/scripts.yaml` Format

```yaml
scripts:
  - name: termux-browser
    order: 1
    when: post_start          # pre_start | post_start
    platform: termux          # all | termux | linux | windows | macos (or list)
    mode: background          # sequential (wait) | background (fire & forget)
    enabled: true
    command: |
      termux-web {{URL}}

  - name: pre-check
    order: 10
    when: pre_start
    platform: all
    mode: sequential
    timeout_ms: 5000          # default 15000
    on_error: continue        # continue | abort
    cleanup_on_exit: false    # for background mode: kill child on server exit
    cwd: $WORKSPACE           # $WORKSPACE, ~, or relative to ~/.MultiAI
    command: |
      python3 -c 'print("Ready in", "{{WORKSPACE}}")'
```

## Drop-in Folder (`~/.MultiAI/scripts/`)
- Any `.sh`, `.py`, `.js`, or `.mjs` file placed in `~/.MultiAI/scripts/` (not already referenced via `file:` in `scripts.yaml`) is auto-discovered.
- Numeric prefixes set execution order (e.g. `01-init.sh`, `02-notify.py`).
- Include `pre_start` or `pre-start` in the filename to run before server startup.

## Template Variables
Usable inside `command` and `cwd`:
`{{URL}}`, `{{PORT}}`, `{{HOST}}`, `{{WORKSPACE}}`, `{{CONFIG_DIR}}`, `{{SCRIPTS_DIR}}`.

## CLI Helpers
```bash
node src/core/scripts_runner.js --list    # show scripts active on this platform
node src/core/scripts_runner.js --check   # validate scripts.yaml syntax and fields
```
