# Common Issues

Quick fixes for frequently encountered problems.

## Agent Won't Start

**Check these in order:**
1. **CLI installed?** In **Settings > Agents & CLIs**, look for a green checkmark. Red = not found; follow the setup prompt.
2. **API keys configured?** Most CLIs need an API key or sign-in (e.g., `ANTHROPIC_API_KEY` env var). See the CLI's docs.
3. **CLI turned on?** Ensure it's toggled on in **Settings > Agents & CLIs**.

## Agent Stuck (Orange Ring)

The orange ring means the agent is **waiting for permission approval**. Open the agent's CLI view, review the request, and click **Approve** or **Deny**.

To reduce interruptions: enable headless mode for quick agents, or give the agent a higher **Access** level, such as **Auto-accept edits** or **Auto**. Auto uses a check to decide what needs your approval, and the check can be wrong.

## Plugin Not Appearing

1. **App-level enabled?** — **Settings > Plugins** — toggle on.
2. **Project-level enabled?** — **Project Settings > Plugins** — toggle on for this project.
3. **API version compatible?** Check the `core:plugins` diagnostic lines for version mismatch errors.
4. **External plugins enabled?** — **Allow external plugins** in **Settings > Plugins** must be on.

## Git Not Detected

Yellow banner = no `.git` directory found. Options:
- Click **git init** in the banner to initialize
- Dismiss if you don't need Git (worktrees and branch tracking won't be available)

## Slow Performance

**Check:** **Settings > About** — if it shows x64 on Apple Silicon, you're running under Rosetta.

**Fix:** Download and install the **arm64 (Apple Silicon)** build for significantly better performance.

## Updates Not Working

1. Check status in **Settings > Updates** for error messages
2. Click **Check now** to force a manual check
3. Verify internet connectivity and firewall/proxy settings

## CLI View Not Responding

1. **Red ring?** The agent crashed. Sleep it and wake it again. For a quick agent, use **Stop** and start a new one.
2. **No output?** The process may be hung. Use **Sleep**, then wake the agent again. For a quick agent, use **Stop** and start a new one.
3. **Rendering slow?** A large output buffer can slow rendering. Sleep the agent and wake it again to clear it.

## Missing Models

Models come from the CLI, not Clubhouse. If models are missing:
- Update the provider's CLI to the latest version
- Verify API keys are valid with the required permissions
- Check **Settings > Agents & CLIs** for status indicators

## Command Palette Not Opening

If `Cmd+K` doesn't work:
- Ensure focus is on the Clubhouse window (not a pop-out's native input)
- Check **Settings > Keyboard shortcuts** for conflicts
- Try `Cmd+K` from a non-text-input area first

## Still Stuck?

Report issues at [github.com/Agent-Clubhouse/Clubhouse/issues](https://github.com/Agent-Clubhouse/Clubhouse/issues). Include:
- Steps to reproduce
- Log output: in **Settings > Logging**, set the level to Debug and reproduce the problem. Then share the newest `telemetry-*.jsonl` file after checking it. **Logging & Diagnostics** explains how to remove the diagnostic lines.
- Clubhouse version (**Settings > About**)
