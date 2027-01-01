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

  Scenario: An unknown delivery outcome does not send the queued messages again
    Given a failed automatic switch left a saved queue and a pending handoff
    When a wake from the app cannot tell whether its first prompt was accepted
    Then the attempted messages are removed from the saved queue
    And the next wake does not send them again

  Scenario: An unknown delivery outcome on a quota handoff does not send the queued messages again
    Given a quota Action left a saved queue and a pending handoff
    When a wake from the app cannot tell whether its first prompt was accepted
    Then the attempted messages are removed from the saved queue
    And the next wake does not send them again

  Scenario: A queue that cannot be cleared after an unknown outcome is reported
    Given a wake from the app cannot tell whether its first prompt was accepted
    When the saved queue cannot be updated
    Then the error says not to wake the agent again until storage is fixed

  Scenario: A damaged pending record does not block waking
    Given a saved pending handoff whose reason is not text
    When the agent is woken from the app
    Then it starts without replaying the handoff
    And the saved queue is kept

  Scenario: A queue too large for one summary is delivered in full
    Given a failed automatic switch saved more messages than one summary can carry
    When the agent is woken from the app
    Then the remaining messages follow the summary in order
    And each message is sent once

  Scenario: Messages the new session cannot take stay pending for the next wake
    Given a saved queue larger than one summary
    When the new session cannot take the later messages
    Then they stay saved and the handoff stays pending
    And the next wake delivers them

  Scenario: A later part with an unknown outcome is not sent again
    Given a saved queue larger than one summary
    When it is unknown whether a later part was accepted
    Then that part is not sent again

  Scenario: A later part a terminal cannot confirm is not sent again
    Given a saved queue larger than one summary for an agent that starts in a terminal
    When the terminal cannot confirm that a later part was submitted
    Then that part is not sent again

  Scenario: A sent part that cannot be cleared is reported for the next start
    Given a saved queue larger than one summary
    When a sent part cannot be removed from the saved queue
    Then the next start warns that messages may be repeated
    And the handoff stays pending

  Scenario: The summary names the provider the new session runs on
    Given a failed automatic switch left a saved queue and a pending handoff
    When the agent is woken from the app
    Then the summary says the switch did not complete
    And it names the saved provider as the one now running

  Scenario: A quota handoff is delivered as before
    Given a quota Action left a saved queue and a pending handoff
    When the agent is woken from the app
    Then a new session on the target provider receives the saved work
    And the handoff is no longer pending
