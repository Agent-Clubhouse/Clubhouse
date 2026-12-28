Feature: Cross-device approval reconciliation
  Desktop and authorized devices can surface the same pending decisions.
  The host owns the result and devices reconcile from current host state.

  Scenario: The first answer wins for a pending provider permission
    Given Desktop and Clubhouse Go show the same pending permission
    When I allow it from Desktop and then try to deny it from Clubhouse Go
    Then the waiting provider receives the first answer exactly once
    And the late answer is refused
    And the request no longer waits on the host

  Scenario: A provider answer cannot be applied to another agent
    Given a provider permission is waiting for one agent
    When an answer is submitted for that request on a different agent
    Then the host refuses it
    And the original permission still waits for an answer
    When I answer on the original agent
    Then the provider receives that answer

  Scenario: A hook-backed approval expires even if its timer is delayed
    Given a terminal CLI is waiting for Clubhouse to answer a permission hook
    And the approval wait has a deadline
    When a device submits an answer at the deadline before expiry has been processed
    Then the host refuses the answer
    When expiry is processed
    Then the request disappears from the host's pending list
    And the CLI takes over with its own local permission prompt

  Scenario: A call approval is spent by one exact retry
    Given a Clubhouse call needs approval for its reviewed arguments
    When I allow it once from an authorized device
    Then a call with changed arguments cannot use that approval
    And the first exact retry can use it
    And a second exact retry has no approval left to use

  Scenario: A swiped answer can be undone before Clubhouse Go sends it
    Given a provider approval is waiting in Clubhouse Go
    When I swipe to answer and undo before the send window ends
    Then no answer is sent
    And I can still answer if the host shows the request as pending

  Scenario: Clubhouse Go retires an answer captured before reconnection
    Given I swipe to answer a pending provider approval on Clubhouse Go
    When the connection drops before it sends and the phone reconnects
    Then Clubhouse Go does not send the old answer
    And a request that still waits on the host requires a fresh answer

  Scenario: An outstanding question is recovered with current conversation decisions
    Given an unanswered question is older than the visible conversation history
    And a newer provider approval is also waiting
    When Clubhouse Go refreshes the conversation's pending decisions
    Then both waiting decisions are available
    And the older question comes before the newer approval
