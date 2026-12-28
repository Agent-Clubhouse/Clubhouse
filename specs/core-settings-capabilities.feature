Feature: Core settings capabilities
  Desktop settings have different capabilities depending on the
  preference, the action, and where it is performed.

  Scenario: Generic discovery advertises reading without offering editing or preview
    Given the Dispatcher has permission to read app settings and the agent's settings
    And an agent has a saved effort preference
    When I request its versioned capabilities
    Then the catalog lists the sections and settings I can read
    And it identifies how to read them
    And the catalog lists effort as a readable preference
    But it offers no generic way to write or preview a change
    And it leaves specialized operations unclassified
    When the Dispatcher separately reads the agent's effort preference in detail
    Then the read returns the saved effort choice

  Scenario: Discovery keeps wider settings outside an ordinary agent's scope
    Given an ordinary agent is outside a registered project and has no saved agent settings
    When it requests the settings catalog
    Then it can discover app defaults
    But it cannot discover agent or project settings for that location
    And Dispatcher-only sections are absent

  Scenario: Update preferences and updater status have different controls
    Given I am viewing Updates in Desktop Settings
    When I look for settings I can change
    Then I can change Automatic updates and Preview versions
    And a paired host can offer edits for those preferences
    But the updater owns the last check and its outcome
    And generic agent discovery does not list the update preferences

  Scenario: Previewing a move to managed leaves the agent as it was
    Given I have a standalone unmanaged agent that works in its own local worktree
    And it has finished creation and is still listed in the project
    And it has instructions, skills, and MCP servers to bring over
    When I preview moving it to managed from Desktop Settings
    Then I can review the proposed conversion before committing it
    And I can see the number of instruction blocks and the names of the skills and MCP servers it would bring over
    And the agent stays unmanaged until I choose to switch it
    And the paired host settings surface does not offer that conversion

  Scenario: Creating a part and editing a built-in part have different rules
    Given I am in the local instruction block library
    When I create an instruction block
    Then I can save it as a custom part
    When I want to change a built-in instruction block
    Then I can make my own copy
    But the built-in part stays read-only

  Scenario: Editing a shared part previews effects on agents and templates
    Given a custom part is used by more than one agent or template
    When I try to save changes to the part in the local library
    Then I can review which agents and templates the edit reaches
    And I can choose whether to restart affected running agents
    And leaving the preview without saving keeps the existing part
