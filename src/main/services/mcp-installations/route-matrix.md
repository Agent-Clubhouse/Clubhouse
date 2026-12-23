# Per-agent MCP installations

Installing an MCP server for one agent, with its own review, sign-in and stored
credentials, isn't available in any CLI or on any platform. Ordinary MCP setup
is separate and works as before.

What exists:

- The Dispatcher's eight installation tools (`list_mcp_installations` to
  `reload_mcp_install`, in `selection.ts`). They check their input, the caller,
  the target and its permissions, then answer that installation isn't available
  for this CLI yet.
- `INSTALLATION_ROUTES` in `policy.ts`: every launch route is `DISABLED` or
  `Unsupported`. Plugin MCP governance reads it to keep bundled plugin MCP
  servers blocked.

The design was built once, never switched on, and removed because nothing could
reach it: registry, review card, credential vault, OAuth, attestation,
revocation, launch plan, and separate audiences for an install agent's output
and prompts. Commit 97166cec90 is the last one with that code, the reason each
route is disabled, the trust boundaries and the feasibility studies for Claude
Code, Codex and Antigravity. Start there before enabling a route.
