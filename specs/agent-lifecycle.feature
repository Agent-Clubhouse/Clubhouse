Feature: Agent lifecycle
  Keep durable work with its project between sessions and start quick work
  when a persistent agent is unnecessary.

  Scenario: Creating a durable agent gives it a project workspace
    Given I have an open Git project with a commit checked out
    And the new agent's default standby branch does not exist
    When I submit the Desktop new agent form for a durable agent in its own worktree with the default branch choices
    Then the agent appears under that project
    And its worktree starts at that commit on a standby branch
    And Clubhouse starts the agent once creation finishes

  Scenario: Cancelling the new agent form leaves the project as it was
    Given I am filling out the new durable agent form for a project
    When I cancel the form before submitting
    Then no new agent appears in that project
    And I can open the form again to create an agent

  Scenario: Waking a sleeping durable agent uses its saved workspace
    Given a durable agent has a worktree with local edits
    When I put the running agent to sleep
    Then it remains listed under its project as sleeping
    And the worktree and edits are still available
    When I wake the agent
    Then it starts in the same worktree with those edits available

  Scenario: A backup can be shown but cannot authorize a wake
    Given a durable agent's saved settings are corrupt
    And an older valid backup contains that agent
    When I look at the project's agents
    Then the agent can be shown from the backup
    When I try to wake it
    Then Clubhouse refuses because it cannot verify the saved execution policy
    And the saved settings and backup remain available for explicit recovery

  Scenario: A pre-existing standby branch stays with the repository
    Given the project already has an available branch with the new agent's default standby name
    When I create a durable agent in its own worktree with the default branch name and base
    Then the agent uses the existing branch
    When I delete the agent and its clean worktree
    Then the existing branch remains in the repository

  Scenario: Deleting a parent agent asks what to do with its helpers
    Given a durable agent still has helpers
    When I request deletion without choosing what to do with them
    Then Clubhouse presents the helpers for a decision
    And the parent and helpers remain registered
    When I choose to keep the helpers and finish the deletion
    Then the parent is removed and the helpers are released from it

  Scenario: Quick work starts without creating a durable agent
    Given a project is open and ready for work
    When I start a quick agent with a task
    Then the quick agent starts in the project and receives the task
    And the task does not create a durable agent to wake later
