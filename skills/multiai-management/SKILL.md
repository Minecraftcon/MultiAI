---
name: multiai-management
description: Inspect, list, or manage MultiAI models (~/.MultiAI/models.yaml), reasoning/thinking parameters, context lengths, API keys, config paths, and pre_start/post_start scripts. Read this skill for ANY question or task about MultiAI models, settings, or setup.
---

# MultiAI Management

This skill bundles sub-skills for configuring and managing MultiAI. Read the relevant sub-skill file (located in the same directory as this `SKILL.md`) using `read_file` before making changes:

- **Add Models & Thinking/Context Config** — `skills/add-models/SKILL.md`
  - Adding providers and models to `~/.MultiAI/models.yaml`
  - Model fields (`id`, `name`, `max_context_tokens`, `supports_tools`, `supports_vision`)
  - Reasoning/thinking controls (`reasoning_control`, `reasoning_efforts`, `default_reasoning_effort`, `reasoning_param`)
  - Provider quirks & modular provider rules

- **Config Locations, Keys & Storage** — `skills/config-and-paths/SKILL.md`
  - Where `models.yaml`, `config.ini`, `scripts.yaml`, `shadow_git/`, and `chat/` live
  - Desktop vs. Termux (`com.termux`) paths and API key environment variables (`~/.bashrc`)

- **Pre/Post Start Lifecycle Scripts** — `skills/lifecycle-scripts/SKILL.md`
  - Configuring `pre_start` and `post_start` scripts in `~/.MultiAI/scripts.yaml`
  - Drop-in scripts in `~/.MultiAI/scripts/`, platform filters, template variables, and CLI helpers
