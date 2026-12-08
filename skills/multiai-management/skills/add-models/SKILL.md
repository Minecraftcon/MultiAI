---
name: add-models
description: How to add providers and models to MultiAI models.yaml, including context length, tool/vision flags, and reasoning/thinking effort parameters.
---

# Adding Providers & Models (`models.yaml`)

## Where to Edit
- **Live user config (active at runtime):** `~/.MultiAI/models.yaml`
- **Repo template (defaults for fresh installs):** `<repo>/models.yaml`
- Always validate YAML after editing (`python3 -c 'import yaml; yaml.safe_load(open("..."))'`).

## Provider Block Format

Any OpenAI-compatible provider works with `type: openai_compatible` (handled by `src/providers/llm/generic.js` — no new `.js` provider file needed):

```yaml
providers:
  myprovider:
    name: My Provider Display Name
    type: openai_compatible        # or google, anthropic, etc.
    api_key_env: MY_PROVIDER_API_KEY
    base_url: https://api.example.com/v1
    default_max_tokens: 32768
    reasoning_param: reasoning_effort   # optional override (default: reasoning_effort)
    headers:                            # optional extra HTTP headers
      HTTP-Referer: https://localhost
    models:
      - id: model-id-sent-to-api
        name: Human Friendly Model Name
        supports_tools: true
        supports_vision: false
        max_context_tokens: 131072
        default: false
```

## Model Fields Reference

| Field | Type | Purpose |
| --- | --- | --- |
| `id` | string | Exact model ID sent in API requests |
| `name` | string | Display name in the WebUI model picker |
| `supports_tools` | boolean | Enables tool calling (`run_task`, `read_file`, etc.) |
| `supports_vision` | boolean | Enables image attachments |
| `max_context_tokens` | number | Context window limit used for compaction & UI display (`context_length` is also accepted) |
| `default_max_tokens` | number | Max output tokens (can be set at provider or model level) |
| `default` | boolean | Marks the default model for that provider |

## Reasoning / Thinking Control Parameters

Add these fields to any model that supports configurable reasoning effort:

```yaml
      - id: nvidia/nemotron-3-super-120b-a12b
        name: NVIDIA Nemotron 3 Super 120B A12b
        reasoning_control: true
        reasoning_efforts: [none, low, medium, high]
        default_reasoning_effort: medium
        supports_tools: true
        supports_vision: false
        max_context_tokens: 131072
```

- `reasoning_control: true` — Enables the reasoning effort selector button beside the model picker in the WebUI (`src/server/routes/config.js` forwards it to `/api/models`).
- `reasoning_efforts` — Ordered list of allowed values (e.g. `[none, low, medium, high]` or `[low, medium, high]` or `[none, low, medium, high, xhigh, max]`). Defaults to `["low", "medium", "high"]` if omitted.
- `default_reasoning_effort` — Initial selection when no per-model choice is saved in `localStorage`.
- `reasoning_param` — Optional payload key name (set on provider or model; defaults to `"reasoning_effort"` in `src/providers/llm/base.js`).
- **Google Gemini (`src/providers/llm/google.js`):** Automatically maps `reasoning_effort` (`none` -> `thinkingBudget: 0, includeThoughts: false`; `low`/`medium`/`high` -> appropriate thinking budget).

## Provider Quirks Rule
Any provider-specific model or API quirk must be handled in `src/providers/llm/` (never add provider-specific workarounds in `UI/webui/`).
