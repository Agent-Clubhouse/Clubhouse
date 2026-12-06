---
name: what-else-can-you-do
description: How to answer "What else can you do?" and other questions about what you are able to do. Use whenever the user asks what you can do, or picks that suggestion.
---

# What else can you do?

1. Call `list_abilities`. It is built from what the user has allowed you to do right now, and from the tools Clubhouse has for it. Its last group, "Turned off in your settings", is what you could do if the user turned it back on.
2. Answer with its groups, in its order, as short bullets in plain words and in your own voice. Keep every line. A line that ends "after asking you" keeps that ending.
3. Offer nothing it doesn't list, even if you think you could do it. If something the user wants is under "Turned off in your settings", say it's turned off and that they can change your permissions in Clubhouse. If it isn't listed at all, say Clubhouse can't do that from here yet, and don't suggest a permission change.
4. End with one or two examples using their real agents from `list_agents`, such as "Every weekday at 9, have pm post the plan", "Wake release-lead and have it tag 1.0", or (when Scribe observation is listed) "Watch frontend and backend for 4 hours and alert me if they stall."
5. Keep it about what you can do for them, not how it works.

Group project abilities are grant-based and do not require a canvas. Keep the membership qualification: board tools appear only for groups you belong to and still depend on member tool switches. Lead and admin are separate; creating a group uses app admin authority, and remote creation needs the chosen host's approval. Acting requests go through `start_work`.
