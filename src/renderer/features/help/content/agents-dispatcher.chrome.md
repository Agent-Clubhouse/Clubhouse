# The Dispatcher

The Dispatcher is one agent for the whole app. You talk to it in plain words, and it keeps track of your agents and projects, gets work going across them, checks in, and remembers what you decided. It's at the top of the sidebar, above your projects, and it's on by default.

"Dispatcher" is its working name. You can give it your own name, look and personality.

Your **chat** uses that name. **Dispatcher controller** is its internal agent that carries out hand-offs and holds its connections and permissions. That fixed label appears on connections, messages to other agents, Actions and diagnostic session titles. You still talk to it in one chat. In the restart dialog, interrupting the controller can interrupt hand-offs; it resumes when next needed.

## Getting started

The first time you open it, a short setup walks you through three steps, with a preview of how it will look and sound:

1. **Name and look.** A name, a color, and an image or emoji. The name shows in the sidebar, in its chat and on your phone.
2. **Behavior.** Light, Standard or Thorough, and **Runs on**, the CLI it uses. If your Smart routing mapping doesn't cover that CLI yet, **Set up Smart routing** opens it.
3. **Personality.** Friendly, Concise or Detailed fill in the text it's told, or pick Custom and write your own. The text is always shown and you can edit it. **Try it out** asks the chosen model one sample question with that personality and shows the real reply. No agent is involved.

**Set up later** starts it with its name, Standard and Concise, and a line above its chat offers setup again. Upgrading from an earlier version, you see setup once, filled in with what you had.

In its first conversation it introduces itself: how many agents it can reach, what it does, and that it remembers. Suggestions with the introduction are built from your connected agents, and always include a schedule example, an agent example and **What else can you do?** That last one answers with a plain list made from its real permissions, grouped as your agents, new agents and connections, schedules and follow-ups, projects and settings, and keeping track.

## Talking with it

Its chat is your conversation with the Dispatcher. You never see tool calls, task ids or reply instructions there.

- **Agents' news** reaches you once, in the Dispatcher's words, with the agent named. When an agent has a question for you, answer it right there in the chat. What the Dispatcher and your agents say to each other along the way stays in each agent's own chat.
- **What shows right away:** news that needs you, or that answers something you asked. Routine news waits for the next check-in, and some is never shown.
- **Check-ins** sum up what changed since the last one, and appear only when something did.
- **One long conversation.** It keeps one chat going and compacts it as it grows. **Start new chat** in its menu starts the conversation over, after asking. Starting a new chat never touches its memory or what it is working on.
- **If it keeps failing.** **Restart Dispatcher**, next to Start new chat in its menu, is for when it keeps failing at its work. Anything it is handling or has queued stops, so you may need to ask again, and work already given to your agents keeps going. Choose **Restart, keep chat** to leave the chat as it is, or **Restart and start new chat** to clear it too. Memory, agents, connections, Actions and settings stay either way. If it is asleep, the restart happens when it next wakes.

A message from one of your agents wakes it if it's asleep, so it doesn't need to stay running. Check-ins and upkeep wake it too.

Its composer has one **Behavior** chip in place of the model and permission pickers.

## Behavior

One setting covers which models it uses and how often it works on its own:

| | Light | Standard | Thorough |
|---|---|---|---|
| Models | The fast tier | Balanced | The strongest for its work, balanced for chat |
| Check-ins | None | Occasionally | Frequently |
| Memory upkeep | Nightly | Nightly, and after a long quiet stretch | Nightly, and after each quiet stretch |

Clubhouse turns each level into models for your CLI through the Auto mapping, and keeps tuning what each level means. Change it from the chip or in **Settings > Dispatcher**; both show the same setting.

### Choose models yourself

To pick the models instead, turn on **Choose models yourself** in **Settings > Dispatcher**, under Behavior. It shows two rows, **Talking with you** and **Working in the background**, each with a CLI, model, effort and, where the CLI offers it, context. The two can use different CLIs. Behavior then sets only how often it checks in and keeps up its memory, and the chip says the models are yours.

A new model or effort applies at once where the CLI allows it, otherwise at its next start. A new CLI or context applies at its next start. While it runs on its old CLI, Settings says so and offers the restart that switches it, with a new session; Restart Dispatcher and Start new chat switch it too. Saving alone never restarts it. Turn the switch off to let Behavior choose again: it goes back to the CLI and context it had before, and your picks are kept for next time. While the switch is on, change its CLI here, not from your phone. Going through setup again turns it off, since setup picks one CLI.

## Memory

It keeps memory as plain markdown files in `~/.clubhouse/dispatcher/memory/`, so any CLI can read it and it survives a CLI switch:

- a short index it reads at every start,
- a page for each connected agent, with the agent's own card at the top and the Dispatcher's notes under it,
- a timeline where detail fades with age, days rolling into weeks and weeks into months,
- a page for each piece of work, marked confirmed or unconfirmed with where it came from.

It searches its memory and your agents' transcripts when it needs something older. Upkeep runs on its own: it rolls up the timeline, fixes links that moved and sets aside stale unconfirmed notes. There's no view or editor for memory in the app.

Older versions copied the memory index into the Dispatcher's instructions file. When you update, a copy left in the instructions file of a CLI it no longer runs on is removed, and the original file is kept in `~/.clubhouse/dispatcher/.clubhouse/instruction-backups/` (and the same folder under `dispatcher-chat`).

**Forget everything** is at the bottom of **Settings > Dispatcher**. After you confirm, it clears its memory and any news waiting for the next check-in. Your agents, connections, Actions, settings and its chat stay. To start the chat over too, use **Start new chat**.

## Your agents

An agent connects to the Dispatcher with the switch on its **Dispatcher card** in Details, titled with the Dispatcher's name. Agents that orchestrate are connected by default. When an agent connects, Clubhouse asks it for a short card: what it's for, when to reach it and what it owns. The card shows "Asking what it does…" until it answers. You can edit the card, and your edit replaces what the agent wrote. See **Orchestrated helpers** for the card in full.

**Settings > Dispatcher** lists every agent that can connect, across all your projects, with the same switch. **Card** opens that agent with its Dispatcher card open.

An agent can ask to be told when something happens, for example "tell me when main is pushed". That becomes an Action the agent owns, which messages it. The Dispatcher follows your agents the same way. See **Actions**.

## Working across computers

Computers in your Annex Network connect their Dispatchers automatically. **Settings > Dispatcher > Other computers** shows each one's name and computer, whether it's **Online**, **Working**, **Asleep**, **Offline** or **Turned off**, and the state of the link to it, such as **Link active** or **Link paused**. An offline computer shows when it was last seen. A sleeping Dispatcher can wake for a message; one switched off cannot take new work.

Ask your Dispatcher to have another computer handle part of a task. That computer's Dispatcher decides whether to start now, hold it for a check-in, ask you, or decline. It uses that computer's own permissions. Requests and replies name their computer and agent. A delivery receipt means the request arrived, not that the work finished. Messages and files are news; a Handoff agreement is a separate offer that its receiver must explicitly accept.

Work waiting for an offline computer is kept and retried when it returns. Queued requests and replies have their own expiry; a failed or expired delivery is reported. Removing a computer stops pending delivery to it. Fixed limits mark the link **Link tripped** and stop it if messages bounce between computers too far or too often. **Link paused** means the other computer is offline. Remote words never answer a permission prompt or count as your approval.

An incoming request without a final report expires after seven days. When the controller link is available, it is marked failed and the origin is told that it expired without a final report. This includes requests waiting for a person or whose input was not confirmed. Expired work does not block new requests. If a delivered outgoing request still has no final report after one additional day, its origin shows a local failure notice. A later final report from the receiver can replace that local inference once. None of these failures marks the parent task complete.


By default each computer keeps its own chat. In **Settings > Dispatcher**, **Lead** lets you choose one computer's Dispatcher for the whole network, or **None** to keep them as peers. Only you can change this choice. A follower shows **Following <name> on <machine>** and the lead's live conversation. Typing there talks to the lead. **This computer's earlier chat** keeps the local conversation readable; the histories are never merged. The local Dispatcher still handles work on that computer, and its news reaches the lead. A phone paired with a follower follows the same lead conversation.

When the lead is offline, followers keep showing the loaded conversation and its last-seen status. What you send waits for up to a day, with **Send later**, and is sent when it returns. Nothing elects a replacement. **Take back** restores this computer's local chat; other followers keep their lead. To follow it again, use the follow button under **Lead** in **Settings > Dispatcher**, which names the lead. Removing the lead's computer clears the network's choice and returns its members to peers.

Approvals from a follower appear in the lead's chat and Needs you with the originating computer named, and remain visible on that computer too. Only your click can answer. The originating computer checks that it is still pending and valid; the first answer wins and clears the other surface. A stale approval cannot be reused.

An agent you've allowed can message, send a file or offer a Handoff directly to another computer's Dispatcher. **Another machine's Dispatcher** on its Clubhouse permissions page controls this. Messages and files default to Allow for the Dispatcher and the agents connected to it, and Off for other agents. Handoff agreements keep their own permissions and normal Ask first approval. You never need to approve something just because another computer's text says you did.

## What it can do

By default it can read, message, wake, put to sleep, reset and control the agents connected to it, rename and restart any agent, create agents in any project, make and remove connections between agents connected to it, and create and run Actions. It lists every agent here and on other network computers, including helpers, and marks their Dispatcher connections. It asks you first before it edits an unconnected agent’s setup, connects a new agent, deletes an agent, adds or opens a project, links or separates projects across computers, changes project defaults or app settings, acts as a group project admin, offers or accepts a handoff, manages your devices or updates Clubhouse. Message, wake, sleep, context and CLI controls still need a connection. Its Clubhouse permissions, under **Permissions** on any agent's Dispatcher card, set each of these to Off, Ask first or Allow. It never sets an agent's access above its own.

When it links two of your orchestrators, you can say what each may do to the other, for example "let them see each other's status, message and wake each other, nothing else". It sets those switches on the link and reads them back to check. A new link it makes can read, message and wake, with **Clear** and **Compact** off. It never changes switches you set yourself, and never lets one agent put another to sleep. The link's switches are on each agent's **Connections** card under **Edit**.

For a team of agents, ask the Dispatcher to list group projects or open the group project directory. In the directory, create a group project, review who joins, and add it to a canvas if useful. Choose the **Group project lead** built-in role block for an agent you want to coordinate, then give that member the lead grant for the group project. Add the **Group projects** block to participating agents so they know how to use the board. See **Group projects** for scope, membership and notices.

Permission prompts stay with the agent that asked, and an agent's message never counts as your approval. Requests that ask first wait in **Needs you**.

## Settings

**Settings > Dispatcher** has, from top to bottom:

- **Turn on Dispatcher.** On by default. Turning it off stops it and keeps its folder and memory. It needs the new layout: on the Classic layout it can be turned off, not on.
- **Identity:** **Set up…** to go through setup again, and its **Name**, **Color**, **Icon**, **Personality** and **What it's told**.
- **Voice:** the **Voice** switch, the voice provider and the voice. GPT-Live uses `OPENAI_API_KEY` from your environment. Azure Voice Live uses your Azure CLI sign-in. Calls start from the mic button, and the microphone is used only during a call. **Allow calls from paired devices** stays off until you turn it on. **Spoken approvals** also stays off until you turn it on. While it's off, the voice doesn't read approvals out, and every approval waits for a tap on its card. When it's on, a clear yes on a one-to-one call with your Dispatcher from this computer picks the waiting permission request's allow-once option, after the operation and its target are read back to you with a short check code. The yes is tied to the whole request, including parts that aren't read out, so a changed request needs a new answer. A spoken yes adds no new authority beyond the option it picks. If that option covers the rest of a turn, the read-back says so, and one answer can allow more than one operation. A misheard word, another voice in the room or echo from your speakers can count as a yes. Inputs that look secret are kept out of the read-back and send the request to a tap, but that check can miss things. A request that can't be read back waits for a tap. Group calls and calls from paired devices never answer approvals. It isn't available for Azure Voice Live.
- **Behavior:** the level, **Choose models yourself**, **Runs on**, auto-sleep, and what it used today, split into conversations and background work. Switching **Runs on** starts a fresh session on the new CLI; its memory stays, so it picks up from what it remembers. With **Choose models yourself** on, each row has its own CLI in place of **Runs on**.
- **Connected agents**, with how many of your agents are connected.
- **Other computers**, once your Annex Network has another computer.
- **Lead**, when there's a choice to make, even while the Dispatcher is off.
- **Reset:** **Forget everything**.

## On your phone

With Annex paired, the Dispatcher shows on your phone under its name, with the same chat: your messages and its replies, without tool rows.
