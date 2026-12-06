# Lifecycle Scripts (`~/.MultiAI/scripts.yaml` & `~/.MultiAI/scripts/`)

MultiAI can run custom commands or script files automatically **before** (`pre_start`) or **after** (`post_start`) the server starts.

## Quick CLI Helpers

```bash
# Show which scripts will run on this device (desktop vs Termux)
node src/core/scripts_runner.js --list

# Validate ~/.MultiAI/scripts.yaml syntax and fields
node src/core/scripts_runner.js --check
```

---

## Option 1: `~/.MultiAI/scripts.yaml` (Recommended)

Use YAML with `|` for multiline bash/python/node commands (no quote-escaping needed):

```yaml
scripts:
  - name: termux-browser
    order: 1
    when: post_start
    platform: termux
    mode: background
    enabled: true
    command: |
      termux-web {{URL}}

  - name: env-check
    order: 10
    when: pre_start
    platform: all
    mode: sequential
    timeout_ms: 5000
    on_error: continue
    enabled: true
    command: |
      python3 -c 'print("Workspace:", "{{WORKSPACE}}")'
```

### Fields

| Field | Values / Type | Default | Description |
| --- | --- | --- | --- |
| `name` | string | `script-N` | Display name in server logs |
| `order` | number | `100` | Execution priority (lower runs first) |
| `when` | `pre_start` \| `post_start` | `post_start` | `pre_start` runs before port bind; `post_start` runs after server listens |
| `platform` | `all`, `termux`, `linux`, `windows`, `macos` (or array) | `all` | Filter which device runs the script (`linux` excludes `termux`) |
| `mode` | `sequential` \| `background` | `sequential` | `sequential` waits for exit before next order; `background` runs detached |
| `enabled` | `true` \| `false` | `true` | Temporarily disable without deleting |
| `timeout_ms` | number | `15000` | Timeout in ms for `sequential` mode (`0` = no timeout) |
| `on_error` | `continue` \| `abort` | `continue` | `abort` stops startup if a `pre_start` script fails |
| `cleanup_on_exit` | `true` \| `false` | `false` | Kill `background` child process when MultiAI exits |
| `cwd` | path string | `$WORKSPACE` | Working directory (`$WORKSPACE`, `~`, or relative to `~/.MultiAI`) |
| `command` | string | — | Inline shell command/script |
| `file` | path string | — | Script file inside `~/.MultiAI/scripts/` (`.sh`, `.py`, `.js`, `.mjs`) |

### Template Variables

Usable inside `command` and `cwd`:
- `{{URL}}` — e.g. `http://localhost:8080`
- `{{PORT}}` — server port (e.g. `8080`)
- `{{HOST}}` — resolved host (e.g. `localhost`)
- `{{WORKSPACE}}` — active workspace directory
- `{{CONFIG_DIR}}` — `~/.MultiAI`
- `{{SCRIPTS_DIR}}` — `~/.MultiAI/scripts`

---

## Option 2: Drop-in Files in `~/.MultiAI/scripts/`

Any `.sh`, `.py`, `.js`, or `.mjs` file placed in `~/.MultiAI/scripts/` (not already referenced via `file:` in `scripts.yaml`) is auto-discovered:
- Prefix with a number for order: `01-init.sh`, `02-notify.py` (default order `100`).
- Include `pre_start` or `pre-start` in the filename to run before server startup (otherwise `post_start`).
- Files starting with `.` or `_` are ignored.
