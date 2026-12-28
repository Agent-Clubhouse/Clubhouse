Feature: Paired command receipts and reconciliation
  A controller uses the original command identity to resolve its outcome.
  A receipt can confirm dispatch while the agent is still working.
  When the receipt is unavailable, the controller checks the host state for the effect.

  Scenario: An original command keeps one receipt when its reply is lost
    Given the paired desktop has accepted a command
    And the reply is lost before my controller receives it
    And I do not yet know whether the desktop dispatched the command
    When I reconnect to the same running desktop while its receipt is still retained
    And I check for the outcome using the original command identity
    Then I can recover the command's dispatch status
    And checking the outcome does not run the command again
    And dispatch can be confirmed before the agent has finished its turn
    When the same paired controller submits the identical request again within retention
    Then the host returns the original receipt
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
    Given the reply to my command was lost
    And the host's receipt retention has ended
    When I check for the original receipt
    Then the host cannot confirm the outcome from that receipt
    And the controller does not treat the missing receipt as a refusal
    And I can refresh the relevant state before deciding whether more work is needed

  Scenario: A restarted host cannot confirm an earlier command from its old receipt
    Given I sent a command and did not receive its outcome
    And the paired desktop restarted before I recovered the receipt
    When I reconnect and check that original command
    Then a receipt from the earlier run is no longer available
    And the request from that run cannot be used as a command for the new run
    And the controller refreshes current state before I decide whether to act again
