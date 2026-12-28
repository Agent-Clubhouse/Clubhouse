Feature: Helper presets and requests
  A helper request can name its provider and model or use a difficulty preset.
  The host resolves the request, including when approval comes from Clubhouse Go.

  Scenario: An explicit provider request can use the provider's own model default
    Given a Claude Code orchestrator can request a helper on Codex
    And Codex has a saved Hard preset
    When the orchestrator names Codex without a model, effort, or difficulty
    Then the helper is planned on Codex
    And Codex supplies its own model and effort defaults
    And the routing explanation identifies an explicit request

  Scenario: A difficulty request uses the orchestrator's provider and its saved preset
    Given a Claude Code orchestrator has a saved Hard preset on Claude Code
    And that preset has an available model and effort
    When the orchestrator asks for a Hard helper without naming a provider
    Then the helper is planned on Claude Code with the saved model and effort
    And the routing explanation identifies the preset choice

  Scenario: A named model without an effort leaves the effort to Claude Code
    Given the Claude Code Hard preset pairs Opus with high effort
    And Sonnet is also available
    When the orchestrator requests a Hard helper and names Sonnet without an effort
    Then the helper is planned with Sonnet
    And Claude Code chooses the effective effort without inheriting high effort from the preset
    And the routing explanation identifies the named model choice

  Scenario: A stale preset falls back to an available built-in on the same provider
    Given a saved Claude Code Hard preset names a model that is no longer offered
    And Claude Code still offers its built-in Hard choice of Opus at high effort
    When the orchestrator requests a Hard helper on Claude Code
    Then the helper is planned on Claude Code with Opus at high effort
    And the explanation identifies the built-in fallback
    And the saved choice is still available to review or reset

  Scenario: Approval checks whether a held difficulty still has a valid preset
    Given a Claude Code Hard helper request is waiting for approval
    And its saved model was available when the request was made
    When neither the saved nor the built-in Hard choice is available at approval
    And I approve the request from Desktop or Clubhouse Go
    Then the host refuses the start and explains that no Hard preset is available
    And no helper is created
    And the answered request disappears from the waiting list

  Scenario: A difficulty without a saved choice uses the built-in preset
    Given a Claude Code orchestrator has no saved Medium preset
    And the provider offers Sonnet at medium effort
    When the orchestrator asks for a Medium helper
    Then the helper is planned with Sonnet at medium effort
    And the routing explanation identifies the built-in choice

  Scenario: Waking a pinned helper while Smart routing is on warns without overriding the saved choice
    Given a sleeping helper was started with an explicit Codex and model choice
    And Smart routing is now enabled for its orchestrator and project
    When the orchestrator wakes that helper
    Then the helper still resumes on its saved Codex and model choice
    And the wake result includes a non-blocking warning explaining the choice was not re-evaluated

  Scenario: Waking a pinned helper while Smart routing is off and quota is healthy emits no warning
    Given a sleeping helper was started with an explicit Codex and model choice
    And Smart routing is off and the provider quota is healthy
    When the orchestrator wakes that helper
    Then the helper resumes on its saved Codex and model choice
    And no stale-pin or quota warning is returned
