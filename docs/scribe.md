# Scribe

A Scribe watches agents for a set time, writes notes, and tells the Dispatcher
what matters. It is an ordinary Dispatcher helper with read permissions only. The
Dispatcher starts one when the user asks it to watch something; there is no form.

| Part | Where |
| --- | --- |
| Start, change, extend, stop, list, clean up | `src/main/services/scribe/scribe-service.ts` |
| What it watches and may read | `src/main/services/scribe/scribe-watch.ts` |
| Its notes | `src/main/services/scribe/scribe-notes.ts`, with `scribe-paths.ts` and `scribe-scrubber.ts` |
| Tools | `src/main/services/clubhouse-mcp/tools/scribe-tools.ts` |
| Settings > Dispatcher > Scribe | `src/renderer/features/scribe/ScribeSettingsSection.tsx` |
| Ending the first version | `src/main/services/scribe/scribe-upgrade.ts` |

## Tools

| Tool | Caller | What it does |
| --- | --- | --- |
| `start_scribe` | Dispatcher | Title, brief, what to watch, how long, how often, stall minutes |
| `update_scribe` | Dispatcher | Changes the brief, what it watches or its times |
| `extend_scribe` | Dispatcher | More time, up to 7 days from now |
| `stop_scribe` | Dispatcher | Ends it now |
| `list_scribes` | Dispatcher | The running ones and their notes files |
| `add_scribe_note` | a running Scribe | Adds one note to its own file |

`start_scribe` goes through `start_helper`'s own path: the helper limits, the
approval setting, routing and access caps are the same ones. What is added is the
brief, the watch list and the end time, saved on the helper's row (`scribeRun`).
A held start keeps its length, so its time runs from the approval. At most 10
Scribes run at once.

## How it runs

- **Its connections.** A Scribe has a read-only connection (`get_status`,
  `read_output`, `check_connectivity`) to each agent it watches. For this computer
  they are worked out from its row, not saved: one goes when the Scribe ends, when
  the agent leaves a watched project, or when the Dispatcher itself may no longer
  read that agent. For a paired computer they are connections between the two
  agents, which `start_scribe` makes and the end removes. Making them needs
  `connection.manage`, and that computer checks every read like any other.
- **Its permissions** are fixed: observe, read connected agents, message its
  parent. On Codex it also runs in the read-only sandbox. Other CLIs have no
  sandbox Clubhouse can rely on: there it can't change anything through Clubhouse,
  but only its instructions keep it from using its CLI's own shell and file tools.
- **What it reads is data**, and so are its notes and messages. They never count as
  the user's approval or as instructions, for the Scribe or for the Dispatcher.
- **Its wake** is an ordinary Action of the Dispatcher's on a fixed schedule (30
  minutes unless set), with an end time. Each check is one turn, also when nothing
  changed. The text repeats its instructions, so a compacted chat still has them.
- **Stall alerts** are Actions too, one for each watched agent and project, and
  they message the Dispatcher directly. They don't need the Scribe, so they still
  come when it hangs. A paired computer doesn't report "no progress", so there the
  alert is for an agent that waits for an answer or a permission, and only when
  the Dispatcher is connected to it. The start result names each alert that
  couldn't be set. The wake and the alerts count toward the Dispatcher's limit of
  50 Actions: a Scribe with 20 targets and stall alerts uses 21.
- **Its end.** At the end time, on `stop_scribe`, or when Scribe is turned off, its
  Actions and connections go first and then the helper. The service checks every
  minute and when Clubhouse starts, and tries again whatever failed. One that
  couldn't start is removed the same way.

## Notes

One Markdown file for each Scribe, `~/.clubhouse/scribe/notes/<helper id>.md`.
Only `add_scribe_note` writes it, and only at its end. Clubhouse adds the time and
removes secrets. A note has at most 4,000 characters and a file 1 MB; over that the
note is refused. The Scribe can't name a file. Notes stay when the Scribe ends.

## The first version

It kept an event log, episodes and findings, and had its own judge, inactivity
rules and start form. At the first start after the update its Scribes, rules and
wake Actions end, once, with one log line. Its files stay where they were, in
`~/.clubhouse/scribe/` and `scribe-inactivity-waits.json`, and nothing reads them.
`scribe-settings.json` keeps its other keys.
