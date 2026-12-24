# Handoffs

A handoff moves a task, with its files, from one agent to another agent or to another computer's Dispatcher, which picks an agent there. The receiver has to agree first. When it accepts, Clubhouse checks the files, copies them and applies them into a fresh worktree on the receiving side.

It isn't the same as a helper finishing work for its orchestrator. That stays on this computer and needs no agreement.

## Who can offer and accept

Two Clubhouse permissions control handoffs, on the **Clubhouse permissions** page in each agent's settings:

- **Offer handoffs:** the agent may offer its work to another agent or computer.
- **Accept handoffs and apply work:** the agent may agree to receive work and have it applied.

By default the Dispatcher has both at **Ask first**. An agent connected to the Dispatcher has **Offer handoffs** at **Ask first** for offering work to another computer's Dispatcher, and everything else is **Off**. Set either to **Ask first** or **Allow** per agent. A handoff between two agents also needs a connection between them, unless the receiver is a Dispatcher. Clubhouse never creates that connection itself.

A computer's Dispatcher can accept an offer for another agent there, or for a new helper:

- An existing agent must itself have **Accept handoffs and apply work** set to **Allow** for the sender. **Ask first** isn't enough here, because the Dispatcher can't answer another agent's question for it. The Dispatcher also needs a connection to that agent, with waking and messaging it allowed.
- A new helper gets your helper template's permissions and a normal connection to the Dispatcher.

An agent offered work directly accepts it through its own setting, **Ask first** or **Allow**.

Handoffs from other computers in your Annex Network arrive while **Accept handoffs from other computers** is on in Settings, Annex Network. It's on by default. Turn it off to refuse them. Each computer checks its own permissions.

## The prepare-handoff skill

An agent that may offer handoffs gets the built-in **prepare-handoff** skill at its next start ([read the skill](#help:agents-prepare-handoff)). It loses the skill once that permission is Off again. Ask the agent to hand the work off, and the skill walks it through:

1. Writing a brief: the goal, what's done, what's left, how to check it, and open questions.
2. Choosing a mode: **branch** sends an exact pushed branch, **worktree** sends a snapshot of tracked and untracked files.
3. Checking what would be sent, including any ignored files it really needs, such as test fixtures.
4. Resolving what blocks it: files that are too big or look like a secret are left out, and values are never copied into the brief. A project with no Git, no first commit, or registered below its repository root is reported to you.
5. Preparing the exact set of files, within your size limits.
6. Optionally checking which computer has room.
7. Making the offer, telling you its id, and following up.

Managed agents get the skill. A plain agent keeps its own skills folder, so it doesn't.

## What is checked

Files that look like they hold a secret block the handoff until they're left out. Only you can allow a specific file, under **Handoff secret exceptions** in that project's settings, and the receiving computer checks again with its own exceptions. Size limits are yours too, under **Handoff transfer limits** in that project's settings. By default a handoff can hold 1 GiB in total, 256 MiB per file and 10,000 files.

Clubhouse leaves the session config it writes into a worktree, such as its own entry in `.mcp.json`, out of the files it sends. If a commit that isn't on `origin` yet holds some, the handoff is refused until that commit is amended or dropped.

## Starting one

There's no handoff button. Turn on **Offer handoffs** for the agent, then ask it in plain words to hand its work off, to another agent or to another computer. The agent follows the prepare-handoff skill and tells you the offer's id. Updates about the offer, such as accepted, declined or applied, arrive in each agent's session as Clubhouse messages.

## After it's accepted

The receiving side gets a fresh worktree at `.clubhouse/handoffs/<id>` in its project, on a `handoff/` branch named after the offer. The receiving agent is woken with the brief and told to continue there. A new helper made for the handoff stays asleep until the work is applied.

An accepted handoff doesn't wait forever. It fails if it gets nowhere for 15 minutes, for example because the sending computer can't be reached, or if one step shows no progress for 5 minutes. A large transfer that keeps moving can take as long as it needs. The reason arrives with the update, in the sending agent's session, or in the accepting agent's session when the sender is on another computer. To try again, ask for a new offer.

Nothing changes for the agent that sent the work. Its worktree and branch stay as they were, and the skill tells it not to keep changing the files it handed off, unless the offer was declined, refused or cancelled.
