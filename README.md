# Clubhouse

A desktop app for running AI coding agents across your projects. Clubhouse wraps coding agent CLIs (Claude Code, OpenAI Codex CLI, GitHub Copilot CLI, and Antigravity CLI) in a native Electron app with chat and terminal views, a cross-project Dispatcher, managed agent configurations, and peer-to-peer remote access through Annex Network and Clubhouse Go.

## Philosophy

Three ideas shape how Clubhouse is built and how contributions are evaluated.

**Agent-first development.** Agents are first-class contributors. Each durable agent gets its own git worktree, standby branch, and isolated configuration. Agents branch, implement, validate, and open pull requests using the same workflow a human follows. The codebase, tooling, and documentation should be equally useful to human and agent contributors. See [PRINCIPLES.md](PRINCIPLES.md) for details.

**Extreme bias for test coverage.** Every PR must include tests. Unit and component tests run in Vitest, and end-to-end tests run Playwright against built app bundles in development Electron. The Annex dual-instance E2E suite launches two Clubhouse instances and tests pairing, remote control, and lifecycle over loopback. If a feature is hard to test, that is a design problem rather than an excuse to skip tests.

**Opinions belong in plugins, not core.** The core host provides capabilities without assuming how you use them. Opinionated workflows such as review flows and visual canvases live in plugins that users choose to enable. The plugin API is versioned so new features land in the latest version while older versions stay supported or are cleanly removed. See [PRINCIPLES.md](PRINCIPLES.md) for the full extensibility contract.

## Experimental paired themes

Paired themes are off by default. In Preview, turn on **Paired themes** in **Settings → Experimental**. Turning Preview off hides Experimental from navigation and restores your saved single theme until Preview is available again. A paused pair keeps its appearance choice. In **Display & UI**, choose from 39 built-in pairs grouped by mood, then select **Light**, **Dark**, or **Match my computer**. Search still finds original names such as Polar Night, which is the Dark side of Frost. Plugin and custom themes keep their own palettes. Turning the experiment off restores the saved single theme.

Sunset Beach, Golden Hour, Mist, Tropical, Harvest, Spring Meadow, Amber Forest, Daffodil, Pumpkin Spice, Coral Reef, Mountain View, and AI Lab each have a dedicated dark palette. Gruvbox, Solarized, Dracula, Tokyo Night, Terminal, Seattle, Electric, and Neon Tokyo each have a dedicated light palette, and Cyberpunk and Neon Cyberpunk share one. The light sides of Graphite and Retrowave are tuned to sit closer to their dark sides. Choose **Match my computer** to switch between the two sides when your system appearance changes. **Theme gradients & fonts** works on both sides.

Canvas zones keep their own theme and follow the app’s appearance in paired mode. Paired computers and phones receive the host’s active palette through Annex. Current paired desktops can choose the host’s pair and appearance after you enable the experiment on the host. Older clients use the concrete theme. With paired themes active, setting a concrete built-in `theme_id` through MCP `set_theme` selects its matching Light or Dark side and can switch away from **Match my computer**. `pair_id` changes the pair and keeps the current appearance setting.

Clubhouse can use a verified theme pack palette at startup. If Clubhouse cannot verify an installed plugin palette in time, including a scoped or linked pack, the matching light or dark fallback can appear briefly until the theme registers. This can happen with Paired themes turned off.

## Building and Testing Locally

### Prerequisites

- **Node.js 22.22.2+ (22.x) or 24.15+ (24.x)** and **npm** (use a current security-patched release)
- **Git**
- **macOS:** macOS 13 or later and Xcode Command Line Tools (`xcode-select --install`)
- **Windows:** Visual Studio Build Tools with the "Desktop development with C++" workload for native module compilation (`postinstall` handles `node-pty` setup)
- **Linux:** `build-essential`, `python3`, `dpkg`, `fakeroot`, `rpm` for packaging, and `xvfb` for headless E2E tests

### Setup

```bash
git clone https://github.com/Agent-Clubhouse/Clubhouse.git
cd Clubhouse
npm install
npm start          # Dev mode with hot reload
```

### Building

```bash
npm run package    # Package the app (no installer)
npm run make       # Build distributable installers
```

| Platform | Output | Location |
|----------|--------|----------|
| macOS | `.app`, `.zip`, `.dmg` | `out/make/` |
| Windows | Squirrel installer (`.exe`, `.nupkg`) | `out/make/squirrel.windows/` |
| Linux | `.deb`, `.rpm` | `out/make/deb/` and `out/make/rpm/` |

### Testing

```bash
npm test                 # All unit + component tests (Vitest)
npm run test:changed     # Related tests for local changes
npm run test:unit        # Main process + shared module tests
npm run test:components  # React component tests (jsdom)
npm run test:e2e         # E2E tests (Playwright, requires packaged app)
npm run typecheck        # TypeScript strict-mode type checking
npm run lint             # ESLint
npm run validate         # Full pipeline: lint, typecheck, test, make, e2e
```

**Test projects in Vitest**

| Project | Scope | Environment |
|---------|-------|-------------|
| `main` | `src/main/**/*.test.ts` | Node |
| `renderer` | `src/renderer/**/*.test.{ts,tsx}` | jsdom |
| `shared` | `src/shared/**/*.test.ts` | Node |
| `integration` | `test/**/*.test.ts` | Node |

**E2E notes**

- Playwright E2E tests run against the built app bundles in development Electron. Run `npm run package` first, or use `npm run validate`.
- On Linux, run E2E tests under a virtual display with `xvfb-run --auto-servernum npx playwright test`.
- Annex dual-instance tests in `e2e/annex-v2/` launch two Clubhouse instances and test pairing, remote PTY, and lifecycle over loopback.

### CI

The `.github/workflows/validate.yml` workflow runs on pull requests and `main` pushes. It covers linting, TypeScript typechecking, unit and component tests, Playwright E2E suites (including chat and Annex dual-instance suites), Linux package smoke tests (`.deb` and `.rpm`), and plugin API contract checks. See [docs/ci.md](docs/ci.md) for the current CI layout and platform matrix.

## Architecture

```
src/
  main/           # Electron main process (services, IPC, orchestrators, MCP bridge)
  renderer/       # React UI (features, stores, plugins, panels)
  preload/        # Context-isolated IPC bridge (window.clubhouse API)
  shared/         # Types and utilities shared across processes
```

### CLIs, chat, and terminal views

The orchestrator layer abstracts CLI-specific logic behind an `OrchestratorProvider` interface, with static policy and capability descriptors in `src/shared/providers/descriptors.ts`. Built-in CLIs are Claude Code, Codex CLI, GitHub Copilot CLI, and Antigravity CLI (off until you turn it on).

Agents can run in a structured chat view (streaming turns, tool calls, permission prompts, questions, images, and session resume) or in a terminal view backed by xterm.js and node-pty. Durable agents support Idle and Sleep/Wake lifecycles, and orchestrator agents can start short-lived helper agents in isolated worktrees. Smart routing can pick a helper's CLI and model preset based on task difficulty and available quota.

### Dispatcher

The Dispatcher is an app-level agent that coordinates work across your projects. You can ask it for status across agents, delegate Tasks to connected agents, set up scheduled or event-driven Actions, and keep persistent notes. The Dispatcher only reaches agents that you explicitly connect to it.

When you delete an agent and choose to remove everything, Clubhouse moves its folder to the system Trash, including unsaved work, so files can be restored. See [deleting an agent and its folder](docs/agent-folder-review.md#deleting-an-agent-and-its-folder).

### Managed agents

Managed agents compose their setup from reusable library parts (instruction blocks, skills, MCP servers, and templates) rather than hand-edited per-worktree files. On each start, Clubhouse joins the agent's instruction blocks into the file its CLI reads (`CLAUDE.md`, `AGENTS.md`, or `.github/copilot-instructions.md`), copies its skills, and writes its MCP configuration. Updating a shared part reaches every agent that uses it on its next start, or you can fork a part for one agent.

### Clubhouse MCP

Clubhouse injects a scoped Model Context Protocol (MCP) server into running agents so they can interact with connected targets.

- **Browser tools** navigate, screenshot, click, and evaluate JavaScript in a Canvas browser widget.
- **Agent tools** send messages, read output, check status, and wake connected agents.
- **Group project tools** post messages and coordinate across multi-agent project boards.
- **Action and settings tools** create scheduled or event-driven Actions and read permitted configuration.

Connections are managed dynamically. Connect two agents or a canvas widget and the agent gains MCP tools scoped to that target.

### Annex Network and Clubhouse Go

Annex Network connects your Clubhouse computers and your phone into a peer-to-peer network with no cloud service in between. Devices authenticate with mutual TLS, Ed25519 identities, and one-time-code pairing (or QR code for a phone).

Paired computers appear in one sidebar so you can view projects, chat with agents, answer permission prompts, and edit remote files across machines. Repositories open on multiple computers can be linked into one project entry, and messages sent to an offline computer wait in order until it reconnects. Pair an iPhone running Clubhouse Go to monitor agents, chat, review changes, and handle approvals on the go.

### Plugin system

Plugins extend Clubhouse with custom tabs, commands, themes, sounds, and canvas widgets. Plugins declare the parts of the plugin API they use (files, git, agents, terminal, and so on), and Clubhouse lists them before you install. Plugins run inside Clubhouse with the same access to your files and accounts as the app, so install only plugins you trust.

Current supported API versions: `0.7`, `0.8`, `0.9`. Plugins on `0.5` or `0.6` are refused. See [docs/sdk-versioning.md](docs/sdk-versioning.md) for each version's status and [PRINCIPLES.md](PRINCIPLES.md) for the versioning contract.

Built-in plugins are Files (Monaco editor and file browser), Terminal, Canvas (visual wiring workspace), Git, Browser, Review, Group Project, and Sticky Note.

## Tech Stack

| Layer | Technology |
|-------|------------|
| Desktop framework | Electron 45 |
| UI | React 19, Tailwind CSS 4 |
| State management | Zustand 5 |
| Code editor | Monaco Editor |
| Terminal | xterm.js 6 + node-pty |
| Canvas layout | ELK (elkjs) |
| Build tooling | Electron Forge, Webpack, TypeScript 5.9 |
| Testing | Vitest, Playwright |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup details, code style, and PR guidelines.

## Principles

See [PRINCIPLES.md](PRINCIPLES.md) for the principles that guide development, including agent-first workflows, test coverage expectations, and the extensibility contract.

## License

MIT. See [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) for third-party licenses.
