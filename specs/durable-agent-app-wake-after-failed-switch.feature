Feature: Waking from the app after a failed automatic switch
  When an automatic switch stops a durable agent and the replacement does not start, Clubhouse
  says the saved work will be delivered on the next wake. That includes a wake from the app.

  Scenario: Waking from the app after a failed switch delivers the saved context and queue
    Given a failed automatic switch left a saved queue and a pending handoff
    When the agent is woken from the app
    Then a new session starts with the continuity summary and the queued messages
    And the saved queue is cleared and the handoff is no longer pending
    And the agent's saved provider is unchanged

  Scenario: A second wake does not deliver the saved work again
    Given the saved work was delivered by a wake from the app
    When the agent is woken again
    Then it resumes its session without the saved work

  Scenario: A failed wake keeps the saved queue and the pending handoff
    Given a failed automatic switch left a saved queue and a pending handoff
    When the agent is woken from the app and its session does not start
    Then the saved queue is kept
    And the handoff stays pending

  Scenario: Retrying after a failed wake delivers the saved work once
    Given a wake from the app failed to deliver the saved work
    When the agent is woken again and its session starts
    Then the saved work is delivered
    And a later wake does not deliver it again

  Scenario: A wake that starts in a terminal delivers the saved work once
    Given a failed automatic switch left a saved queue and a pending handoff
    And chat cannot take the agent so it starts in a terminal
    When the agent is woken twice
    Then only the first terminal session receives the saved work

  Scenario: A pending handoff is delivered after the app restarts
    Given a failed automatic switch left a saved queue and a pending handoff
    When the app restarts and the agent is woken
    Then the saved work is delivered
    And the handoff is still finished after another restart

  Scenario: A quota handoff is delivered as before
    Given a quota Action left a saved queue and a pending handoff
    When the agent is woken from the app
    Then a new session on the target provider receives the saved work
    And the handoff is no longer pending
