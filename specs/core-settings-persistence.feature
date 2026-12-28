Feature: Core settings persistence
  Desktop preferences are saved at their own scope. Inherited choices
  follow the applicable default when there is no override.

  Scenario: Update preferences survive a restart without overwriting update history
    Given the updater has recorded a recent check
    And I have Settings open from before that check
    When I turn on Preview versions
    Then Preview versions is on the next time I open Clubhouse
    And the latest check is still shown
    And Automatic updates keeps its previous setting

  Scenario: A failed save keeps Preview versions off
    Given Preview versions is off
    And Clubhouse cannot persist changes to that preference
    When I try to turn on Preview versions
    Then Settings still shows Preview versions off
    And the attempt does not make Preview features available
    And Preview versions is still off after reopening Clubhouse
    When saving works again and I retry the change
    Then Settings shows Preview versions on
    And the preference allows Preview features

  Scenario: An agent can override the app's chat auto-sleep preference
    Given the app is set to sleep idle chat agents after twenty minutes
    And a chat agent inherits the app preference
    When I set that agent to Never
    Then it no longer sleeps from idleness
    And the app preference still applies to other agents that inherit it
    When I set the agent back to inherit
    Then the app's twenty-minute timeout applies to that agent again

  Scenario: Saved agent MCP selections take precedence over project defaults
    Given a project already has a saved default selection of MCP servers
    And one agent has no saved selection of its own
    And another agent already has an explicitly empty saved selection
    When I read the configured MCP selections for both agents
    Then the first agent's effective selection is the project's saved selection
    And the second agent's effective selection is empty

  Scenario: An unconfigured project has no default MCP selection
    Given a project has no saved default selection of MCP servers
    And an agent in that project has no saved selection of its own
    When I read the agent's configured MCP selection
    Then the readback reports an empty effective selection
    And there is no saved agent choice

  Scenario: A failed Annex Network save preserves the previous preference
    Given the saved preference has Annex Network off on this computer
    And Clubhouse cannot persist changes to that preference
    When I try to save Annex Network as on
    Then the Annex Network switch returns to off
    And reading back the saved preference still shows Annex Network off
    When saving works again and I retry the change
    Then the saved preference reads back as on after reopening Clubhouse

  Scenario: A missing theme pack has a temporary matching fallback
    Given I selected a light theme from a theme pack
    When that theme pack becomes unavailable
    Then Clubhouse uses the built-in light fallback
    And my chosen theme stays selected
    When the theme pack becomes available again
    Then Clubhouse can apply my chosen theme again
