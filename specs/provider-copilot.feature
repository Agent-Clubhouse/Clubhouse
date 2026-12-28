Feature: GitHub Copilot provider behavior
  GitHub Copilot has no plan-quota reader, so Smart routing keeps it as an
  opt-out last resort behind eligible measured and temporarily unreadable
  providers while respecting its runtime, hook, tool, and preset boundaries.

  Scenario: Copilot is allowed as Smart routing's last resort by default and can be turned off
    Given a computer has no saved opt-out for Copilot in Smart routing
    When Smart routing checks whether Copilot may be considered
    Then Copilot is allowed as a last resort
    When Copilot is explicitly turned off for Smart routing in Settings
    Then Auto skips Copilot as turned off for Auto
    And explicit Copilot requests remain unaffected by that opt-out

  Scenario: Unknown Copilot quota never outranks eligible measured or temporarily unreadable providers
    Given Copilot is allowed for Smart routing with no quota reader
    When Claude Code has used 85% of its weekly limit
    Then Auto chooses Claude Code over Copilot
    When Codex has a temporarily unreadable quota and Claude Code is exhausted
    Then Auto chooses Codex as an unknown-quota fallback ahead of Copilot
    When every measured provider is exhausted or near its limit
    Then Auto chooses Copilot and explains that it is an unmeasured last resort
    When reset-aware reserve routing is active with all measured providers blocked
    Then Copilot stays eligible as an unscored last resort instead of failing as incomplete quota

  Scenario: Copilot omits Auto Access and refuses independent execution policies
    Given a Copilot agent is being configured
    When I check the available Access levels for chat and the terminal
    Then chat offers Plan, Ask first, Auto-accept edits, and Full access without Auto
    And the terminal offers only Ask first and Full access
    When a saved Auto agent starts in chat
    Then it clamps down to Auto-accept edits
    When a saved Auto-accept edits agent starts in the terminal
    Then it clamps down to Ask first
    When a launch requests an independent sandbox or approval policy for Copilot
    Then Clubhouse refuses the override for chat, terminal, and headless runs

  Scenario: Copilot chat uses its fixed driver and blocks conflicting terminal hooks
    Given a saved chat driver preference points to another driver
    When Clubhouse resolves the runtime mode for a Copilot chat agent
    Then it ignores the stale preference and uses Copilot's fixed chat driver
    When a chat driver belonging to another provider is requested for Copilot
    Then Clubhouse refuses to bind that driver to Copilot
    When terminal hooks are configured in the agent's workspace for a Copilot chat start
    Then Clubhouse refuses the chat launch with a hook conflict notice

  Scenario: Helper presets reject Copilot's auto alias and resolve independently of Auto opt-out
    Given Copilot's helper preset is edited to use Copilot's own auto model alias
    When Clubhouse checks that preset cell
    Then it marks the cell stale because a preset must name a concrete model
    When Copilot is turned off for Auto selection between providers
    And a caller resolves Copilot's medium helper preset directly
    Then the preset still resolves its configured concrete model and effort

  Scenario: Quick agents keep default tools and headless runs require a mission without per-ID resume
    Given a Copilot quick agent starts with default quick tools across different Access levels
    When Clubhouse prepares the quick agent launch
    Then it leaves Copilot's default tool list unchanged regardless of Access level
    When a headless Copilot command is built without a mission
    Then no command is produced
    When a headless Copilot command is built with a mission and resume enabled
    Then it runs autonomously and continues the most recent session rather than selecting a session ID
