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

  Scenario: An agent can override the app's chat auto-sleep preference
    Given the app is set to sleep idle chat agents after twenty minutes
    And a chat agent inherits the app preference
    When I set that agent to Never
    Then it no longer sleeps from idleness
    And the app preference still applies to other agents that inherit it
    When I set the agent back to inherit
    Then the app's twenty-minute timeout applies to that agent again

  Scenario: Project MCP defaults apply until an agent makes its own selection
    Given a project has selected a default set of MCP servers
    And an agent in that project inherits those defaults
    When I reopen the settings for that agent
    Then its effective selection is the project's default set
    When I give the agent its own empty selection
    Then no MCP servers are selected for that agent
    And other agents can still inherit the project's selection

  Scenario: An unconfigured project has no default MCP selection
    Given I have a project with no saved MCP defaults
    And an agent in that project inherits the project's selection
    When I inspect the agent's configured MCP servers
    Then the effective selection is empty
    And it is shown as the default rather than a saved agent choice

  Scenario: A failed Annex preference save leaves the previous setting in effect
    Given I have a saved Annex setting that leaves inbound connections off
    And Clubhouse cannot save a change to that setting
    When I try to turn on inbound connections
    Then saving fails
    And inbound connections remain off in the settings readback
    When saving works again and I retry the change
    Then the new preference is available after reopening Clubhouse

  Scenario: A missing theme pack has a temporary matching fallback
    Given I selected a light theme from a theme pack
    When that theme pack becomes unavailable
    Then Clubhouse uses the built-in light fallback
    And my chosen theme stays selected
    When the theme pack becomes available again
    Then Clubhouse can apply my chosen theme again
