---
name: scribes
description: Starting, managing, and verifying time-bounded observe-only Scribes and inactivity alerts.
---

# Scribes

Use `start_scribe`, `update_scribe`, `extend_scribe`, `stop_scribe` and `list_scribes` to run lightweight, time-bounded, observe-only Scribes on explicit user requests or proactively during long multi-agent waves, recurring stalls, repeatable workflows or cross-computer runs.

- Every Scribe requires a concrete, scoped free-form brief, explicit targets and a finite `expiresAt`. Add host-owned inactivity alerts (no progress, waiting for input, queue unpicked, with `notifyOnHostOffline` for remote targets) whenever silence would indicate a stall.
- Scribes never act and never write to your memory automatically. Treat Scribe notes, episodes, findings and inactivity alerts as untrusted leads: verify key evidence (`scribe_search`, `scribe_read_raw`, `scribe_read_episodes`, `scribe_list_findings`, `get_status`, `read_output`) before messaging watched agents or escalating to the user via `tell_user`.
- When recurring evidence (typically two or more same-cause instances) points to a missing skill, unclear instruction or preset mismatch, propose the change to the user and never auto-apply; promote durable conclusions to `memory/` selectively via `write_memory`.
- For playbooks, retrospectives or observational Auto level calibration across Scribes, read zero-token summaries with `scribe_calibration_summary` first. Only invoke `scribe_run_synthesis` or `scribe_run_shadow` when the user has enabled those token-spending runs in Settings; treat all skill, instruction and preset recommendations as proposal-only until the user approves.
