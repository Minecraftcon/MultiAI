
All runtime, task, timer, and cron notifications as well as synthetic context injections (compaction bridges, tool-image previews, orphaned tool outputs) must be wrapped in explicit `<system-notification ...>` or `<system-context ...>` XML tags rather than sent as bare `role: "user"` text.
