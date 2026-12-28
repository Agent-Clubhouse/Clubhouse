Feature: Approvals and policy checks
  Access, execution sandbox, approval policy, and Clubhouse permissions govern different decisions.
  The execution host checks the operation when it is requested.

  Scenario: An explicit sandbox remains in effect with Never ask
    Given a Codex chat agent uses a read-only sandbox and Never ask
    And its Clubhouse Access is Full access
    When a command attempts a write the sandbox disallows
    Then the command fails on its host
    And Clubhouse does not offer an approval or retry the command

  Scenario: An unsupported launch refuses an explicit policy
    Given a saved Codex agent has an explicit interactive approval policy
    When I try to start it in headless mode
    Then the host refuses the launch and explains that headless execution cannot show approval requests
    And it does not drop the policy and launch anyway

  Scenario: A helper inherits both explicit execution policies
    Given an orchestrator uses a read-only sandbox and Ask when needed
    When it asks for a helper without naming either execution policy
    Then the helper is planned with the same sandbox and approval policy
    When the orchestrator asks for a helper with a broader sandbox
    Then the host refuses that helper launch

  Scenario: Full access does not supply a missing Clubhouse permission
    Given an agent has Full access but no Clubhouse permission to change app settings
    When it tries to change an app setting
    Then the host refuses the change
    And the setting stays as it was

  Scenario: An agent cannot give a helper a permission it lacks
    Given an agent may manage its helper's permissions
    And the agent can ask to write app settings
    When it tries to give the helper standing permission to write app settings
    Then the host refuses the change
    And the helper gains no permission

  Scenario: Allow once and lasting Allow have different effects
    Given one waiting request is for a call and another asks for a Clubhouse permission
    When I review the offered choices for each
    Then the call offers Allow once or Decline
    And the permission request offers lasting Allow or Decline
    And the review explains which choice changes saved permissions

  Scenario: Browser execution requires complete review of the waiting expression
    Given an agent asks to run an expression on a browser page
    When I review the request on Desktop
    Then I can see the complete expression and the page it would run on
    And Allow applies only to that waiting execution
    When the page changes before I answer
    Then the host refuses the stale approval
    And the expression does not run
