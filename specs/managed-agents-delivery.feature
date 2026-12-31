Feature: Managed agent delivery
  A managed agent starts with the parts selected for its setup and the
  built-in parts that apply to that agent.

  Scenario: Preview shows the selected instructions in delivery order
    Given I am building a managed agent with two instruction blocks
    And the first block tells the agent its name
    When I preview the setup
    Then I see both blocks in the selected order
    And the delivered text preview shows the agent's name
    When I reverse the blocks and preview again
    Then the new order is reflected in the delivered text
    And the draft has not started an agent

  Scenario: A selected skill wins a folder collision with Prepare handoff
    Given a managed agent may offer handoffs
    And its selected skill uses the same folder name as Prepare handoff with different capitalization
    When I preview what will be delivered on the next start
    Then the selected skill is listed for delivery
    And the built-in Prepare handoff skill is skipped
    And Preview names the selected skill and explains the folder conflict
    When the agent starts with that setup
    Then the agent gets the selected skill in that folder

  Scenario: The handoff grant decides whether Prepare handoff is delivered
    Given a managed agent has no selected skill using the Prepare handoff folder
    And the agent cannot offer handoffs
    When I preview its setup
    Then Prepare handoff is absent
    When the agent receives permission to ask before offering a handoff
    And I preview again
    Then Prepare handoff is included alongside the selected skills
    And the agent can receive it on the next start

  Scenario: A saved part edit is delivered at the next start
    Given a running managed agent uses a shared instruction block
    When I save an edit to the block without restarting the agent
    Then the setup shows a change waiting to be delivered
    And the running session still has the instructions it started with
    When the agent next starts successfully
    Then it receives the edited instructions
    And the instruction edit is no longer waiting

  Scenario: A setup includes the required Clubhouse tools
    Given a managed agent has a saved setup from before the Clubhouse tools were required
    And the setup selects a documentation server
    When I preview what will be delivered
    Then the documentation server and the Clubhouse tools are both listed
    When the agent starts successfully with that setup
    Then both servers are included in the managed delivery

  Scenario: A managed agent opts out of MCP isolation
    Given a managed Claude Code agent with an attached documentation MCP
    And the account has an unmanaged personal connector
    When the agent starts with the default Isolate MCPs setting
    Then the agent receives the documentation MCP and the Clubhouse bridge
    And it cannot invoke the ambient personal connector
    When I turn off Isolate MCPs while the agent is running
    Then the setup shows a change waiting to be delivered
    When the agent starts again
    Then the CLI can load its configured personal connector
