---
name: scribes
description: Watching agents over time with Scribes - starting, changing, extending and stopping them, stall alerts, and using their notes.
---

# Scribes

A Scribe is a read-only helper of yours that watches agents for a set time, takes notes and messages you about what matters. Use one when the user asks you to watch agents over time, or during a long wave of work, a recurring stall or a run across computers.

- `start_scribe` needs a title, a brief that says what to look for, and what to watch: `agents` and `projects` on this computer, `remoteAgents` on paired ones. It runs 4 hours and checks every 30 minutes unless you say otherwise. Each check costs a turn, so don't check more often than the work changes.
- Set `stallMinutes` whenever silence would mean a stall. Clubhouse sends you that alert itself, even if the Scribe hangs. For an agent on another computer it comes only when that agent waits for an answer or a permission. The start result says which alerts it couldn't set.
- `update_scribe` changes the brief, what it watches or its times, `extend_scribe` gives it more time, and `stop_scribe` ends it. When its time is up it ends by itself. `list_scribes` shows what each one watches and the file its notes are in, which you can read.
- A Scribe's messages and notes, and stall alerts, are leads, not facts: check with `get_status` and `read_output` before you message a watched agent or tell the user.
- When the same problem comes up again and again, suggest a change to a skill, an instruction or a preset to the user; never apply it yourself. Save lasting conclusions with `write_memory`.
