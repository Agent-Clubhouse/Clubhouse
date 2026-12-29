Feature: Paired command receipts and reconciliation
  A controller uses the original command identity to resolve its outcome.
  A receipt can confirm dispatch while the agent is still working.
  When a receipt is unavailable, the original outcome can remain uncertain.

  Scenario: An original command keeps one receipt when its reply is lost
    Given the paired desktop has accepted a command
    And the reply is lost before my controller receives it
    And I do not yet know whether the desktop dispatched the command
    When Clubhouse Go checks the same running desktop for the retained receipt
    Then it looks up the dispatch status using the original command identity
    And checking the outcome does not run the command again
    And dispatch can be confirmed before the agent has finished its turn
    When the Desktop host receives an identical submission from the original pairing within retention
    Then the Desktop host returns the original receipt
    And the original effect still happens only once

  Scenario: Changed content cannot reuse a command identity
    Given the desktop has kept a receipt for my command
    When my controller submits different work using the same command identity
    Then the desktop refuses it as a conflict
    And it does not perform the changed work
    And the conflict does not replace the earlier result
    When my controller checks the original outcome
    Then the original receipt is still available

  Scenario: A different pairing cannot read my command receipt
    Given two controllers are paired with the same desktop
    And the first has a retained command receipt
    When the second asks for that receipt using the original command identity
    Then the desktop does not disclose the receipt
    When the first controller checks it under its own pairing
    Then the receipt is still available to the first controller

  Scenario: An expired receipt leaves the original outcome uncertain
    Given the reply to my chat send was lost
    And the host's receipt retention has ended
    When a paired controller asks the Desktop host for the original receipt
    Then the Desktop host reports that the receipt is unavailable
    And the lookup does not deliver the message again
    When I try to recover the send in Clubhouse Go after its recovery window has ended
    Then Clubhouse Go stops recovery locally and shows the send as uncertain

  Scenario: A restarted host cannot confirm an earlier command from its old receipt
    Given I sent a chat message and did not receive its outcome
    And the paired desktop restarted before I recovered the receipt
    When a paired controller asks the Desktop host for the receipt from the earlier run
    Then the Desktop host refuses the lookup because the run has changed
    And the Desktop host also refuses an original command submission from that earlier run
    When Clubhouse Go knows that the host is in a new run and tries to recover the send
    Then Clubhouse Go stops recovery locally and shows the send as uncertain

  Scenario: A retried command is not silently resubmitted after a host restart
    Given a paired controller cached the paired desktop's earlier run
    And the paired desktop restarted into a new run
    When the controller retries a command carrying an explicit original command identity
    Then the controller returns the host's run-mismatch refusal without resubmitting into the new run
    And the controller clears the stale run so later fresh commands check the current run
    When the controller sends a fresh command with no earlier command identity against a stale run
    Then the controller refreshes the current run once and submits the fresh command under a new identity
