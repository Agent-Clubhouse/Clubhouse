Feature: Side Panel as a shared space
  Side Panel guiding principles:
  1. The Side Panel is a shared space, not a required one. Routine work stays in the background.
  2. Artifacts are for visual or interactive collaboration.
  3. Browser is for exploring sites together.
  4. Terminal is for troubleshooting together. Routine commands stay in the background.
  5. Files and Changes are for review and diffs, when useful or asked for.

  Sidebar MCP contract: pane_open, pane_state and pane_close act only on the
  calling agent's own panel. Opening a surface is an offer to look together, so
  Follow decides whether it comes forward. Nothing requires an agent to use it.

  Scenario: Routine work leaves the Side Panel closed
    Given an agent whose Side Panel is closed
    When it works and checks its panel without opening a surface
    Then the panel stays closed with no tabs and no unread marks

  Scenario: Follow brings the shared surface forward
    Given a person is following an agent
    When the agent opens an artifact, a site or a file to look at together
    Then the panel opens on that surface
    And the surface has no unread mark

  Scenario: With Follow off, new activity is marked instead of shown
    Given a person is viewing Changes with Follow off
    When the agent opens an artifact, a site or a file
    Then the person stays on Changes
    And the other surface gets an unread mark

  Scenario: Dispatcher Chat shares only Browser and Artifacts
    Given the Dispatcher Chat panel
    When it opens each kind of surface
    Then Browser and Artifacts open
    And Files, Changes and Terminal are refused without changing the panel

  Scenario: Agents and helpers have the full panel
    Given a regular agent and a helper
    When each opens Files, Changes, Terminal, Browser and Artifacts
    Then every surface opens in its own panel

  Scenario: An agent controls only its own Side Panel
    Given two agents with separate panels
    When one opens, reads and closes its panel, and tries to name the other agent
    Then only its own panel changes
    And every request that names another agent is refused
