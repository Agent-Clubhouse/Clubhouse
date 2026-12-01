# #4082 built-in audience wording correction

Reviewed PR parent 1203f4f37169fc07036e5a2ea497c7e54b48cc1a; corrective product 696ec4957bf928775932014a85d51c78859fe686.

Original run 46681232733, Ubuntu2 job 142763104999 and Windows2 job 142763104899, fails dispatcher-text.test.ts > all of the Dispatcher's built-in text > names only tools the agent it is for is offered. Both report: `instructions names call_wire_tool: expected false to be true`. Whitespace-trimmed original log excerpts, raw-log hashes and a local one-test reproduction on committed parent 1203f4f37 are preserved. The runtime registry offers call_wire_tool only to the fixedToolList group; generic built-in Dispatcher instructions also reach audiences without that tool. A conditional mention in those instructions still fails the existing actual-audience inventory.

Only the newly introduced Dispatcher paragraph changes: use each remote connection's listed tools. The unsupported foreign argument refusal keeps its conditional fallback for callers actually offered that tool; ordinary Wake permissions and both-host checks remain as before. No test, assertion, grant, tool registration, transport or effect implementation was changed. No test whitelist or budget was widened. The new paragraph is shorter than the prior one.

Author proof on committed product 696ec4957:

- Complete dispatcher-text suite: 25 passing, including the exact hosted failure.
- Complete agent-addresses plus Dispatcher context: 16 passing; combined text/guidance receipt is 41/41.
- Focused call_wire_tool/MCP05/non-Dispatcher tests in tool-registry, agent-tools and annex-agent-calls: 28 passing, 398 unselected.
- Affected ESLint --quiet and git diff --check pass.

Local Darwin arm64, Node 25.8.1, Vitest 4.1.12; one worker with file parallelism disabled. Tests use synthetic/mocked backend boundaries and do not wake agents, contact real devices or change credentials. Full tsc was not repeated for this Markdown-only production delta. Corrected Ubuntu/Windows hosted confirmation remains pending normal CI; no run was restarted. Windows1's separately reported handoff-secret failure is outside this wording correction and is not claimed resolved. The old 16+30 proof stays attributed to its prior product head, not this successor.

This evidence commit changes no src/test bytes beyond product 696ec4957. A direct final-head complete Dispatcher text and focused guidance run will be reported at handback with its exact full head and receipt SHA256.
