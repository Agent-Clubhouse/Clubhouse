# Remote MCP servers for one agent

An agent can sign in to a remote MCP server, such as a project tracker, a chat tool or another web service. The server belongs to that agent alone. It works the same for the Dispatcher and for any other saved agent on this computer. The Dispatcher's servers are kept once, and both the Dispatcher and the chat you talk to it in can use their tools. Its helpers can't.

## Set one up

1. Open the agent's settings and choose **MCP servers**. For the Dispatcher, open **Settings > Dispatcher**.
2. Under **MCP servers**, choose **Add remote server**. Enter a name and the server's address, for example `https://example.com/api/mcp/<id>`. Leave **Scopes** empty unless the service tells you which to use.
3. To keep the agent from sending or changing anything, turn on **Read-only tools only**. Then save.
4. Choose **Sign in** and finish in your browser.

| Status | Meaning |
| --- | --- |
| Not signed in | No sign-in is saved. |
| Signed in | The agent can use the service's tools. |
| Reconnect needed | The service ended the sign-in, or this computer can't open it. Choose **Reconnect**. |

**Disconnect** deletes the sign-in from this computer, then asks the service to end it if the service supports that. Changing the address or the scopes also ends the sign-in. Deleting the agent deletes its servers and sign-ins.

A CLI that is already running may not notice new tools until its next start.

### Which tools the agent can use

By default the agent can use every tool the service has, including ones that send, change or delete things. **Read-only tools only** leaves just the tools the service marks as read only. That mark is the service's own claim, and a service that marks nothing offers no tools this way.

The tools reach the CLI through the Clubhouse MCP. Codex runs every Clubhouse tool without asking first, so it can send or change things in the service with no prompt. Turn on **Read-only tools only** if you don't want that, above all when the agent also wakes for new activity.

## Let an agent set it up

Agents have Clubhouse tools to inspect their MCP servers and manage remote servers. They follow the same rules as the settings page.

| Tool | What it does | Permission |
| --- | --- | --- |
| `list_agent_mcp_servers` | Shows all of an agent's MCP servers in one unified list (local/shared servers and remote OAuth servers), with no env values or tokens. | See status, output and settings (`agent.read`) |
| `list_remote_mcp_servers` | Shows an agent's remote servers, their sign-in status and settings. | See status, output and settings (`agent.read`) |
| `configure_remote_mcp_server` | Adds a server, or changes one. A new server allows read-only tools only, unless the call says otherwise. | Manage remote MCP servers (`remote_mcp.manage`) |
| `disconnect_remote_mcp_server` | Ends the sign-in. With `remove`, deletes the server too. | Manage remote MCP servers |
| `start_remote_mcp_sign_in` | Opens your browser to sign in. It doesn't wait for you to finish. | Manage remote MCP servers |

**Manage remote MCP servers** is **Ask first** by default. You see the agent, the server, its address and what the agent could do there before anything happens. If the server changes after you allow a call, you are asked again.

An agent can manage only its own servers. The Dispatcher can also manage those of any agent on this computer. The Dispatcher's chat can only look, and hands changes to the Dispatcher. Scribes can't change anything.

If you set the permission to **Allow**, the agent can add servers and give itself all of a service's tools without asking you. You still sign in yourself in the browser, though a service you are already signed in to may ask for little or nothing there. No tool returns a token, a code or a client secret.

## Wake for new activity

This is off until you turn it on for a server. While the app is open, Clubhouse checks the service and wakes the agent when something is new.

- **Check every** (1–60 minutes) is the pace when it's quiet.
- **After new activity, check every** (15–60 seconds) is the pace right after something new. Each quiet check waits half as long again, until it is back at the usual pace.
- When the agent finishes a call to one of the server's tools, a reply may be close, so the checks move to that quicker pace and ease off in the same way. Calling the tool that the checks use doesn't do this. Nor does a call that failed. A wait the service asked for is still kept.
- Checks pause while the computer sleeps. After it wakes there is one catch-up check. That one also keeps a wait the service asked for.
- The first check only remembers where things stand. It wakes nobody.
- If the agent is waiting for an answer from you, or a helper is waiting for one from it, the news is held until a later check.

### Use a tool

Clubhouse calls one of the service's tools with the arguments you give, as a JSON object. The tool runs on every check, so pick one that only reads. This choice isn't limited by **Read-only tools only**.

If the service supports MCP events (`io.modelcontextprotocol/events`), enter an event name instead, or leave the box empty to follow the first event that needs no arguments. Clubhouse then uses the service's `events/poll` cursor, so it hears about each event once.

### Open a web address

Clubhouse sends `GET`, `POST` or `HEAD` to an address on the same site as the server, with the agent's sign-in. The scheme, host and port must all match. `POST` sends no body. `HEAD` compares the `ETag` and `Last-Modified` headers.

### Field to watch

By default the whole answer is compared. If it holds something that changes every time, such as the current time, name the field that matters: `unreadCount`, `cursor`, `data.latestId` or `items.0.id`. A number counts as new only when it goes up.

For a tool, the field is read from `structuredContent`, or from the first text when that is JSON.

## Security

**Sign-in.** OAuth 2.1 with PKCE (`S256`) and dynamic client registration (RFC 7591). Clubhouse finds the sign-in service from the server's 401 answer or its well-known addresses (RFC 9728, RFC 8414), and requires `S256` support. The document for the server's exact address is used first. One for a parent address is used only to find the sign-in service. The `resource` sent when signing in, exchanging the code and renewing (RFC 8707) is always the server's own address, never the parent's. The browser returns to `http://127.0.0.1:<port>/callback`, a listener that serves one sign-in, checks `state` and `iss`, and closes after one use or five minutes.

**Storage.** Tokens are encrypted with the operating system's keychain, in one file per agent and server. If the keychain isn't available, nothing is saved and the sign-in doesn't start. That includes Linux without a keyring. Tokens stay in the app's main process. They are never written to a CLI's configuration or environment, or shown in the window. If the service repeats a token in an answer, a tool's description or its news, it is removed before the agent sees it. That includes a token renewed while the call was open.

Changing the address, disconnecting or removing the server stops every request still open to it. A sign-in cancelled before it is saved is not kept, and the service is asked to end it. If a new sign-in can't be saved when you reconnect, the one you had stays in place. A request made for an earlier address or sign-in is never given a newer token.

**Isolate MCPs.** The tools come through the Clubhouse bridge, which stays on when [Isolate MCPs](managed-agents.md#isolate-mcps) is on. Each request is checked against the running agent's own key, so one agent can't list or call another's tools. The Dispatcher and its chat count as one agent here.

**Requests.** Only `https` to public addresses. Clubhouse looks a name up once, refuses it if any of its addresses is private, local or reserved, and connects to the address it checked. It never follows a redirect and sends no `Origin` header. Answers to a check are limited to 256 KiB. A server on your own network can't be used.

**News from a service is untrusted.** It arrives as a message from Clubhouse with the service's words in one marked block of data, cut to a set length. It is never treated as something you typed. It can't approve a request or change a permission.

It also can't answer a helper's question, but how that is kept depends on the agent. For every agent, the news is held while a question is open. A chat agent has a second guard: Clubhouse knows what started each turn, and refuses an answer from a turn that only such a message started. Clubhouse can't tell what started a turn in a terminal agent, so there holding the news is the only guard.
