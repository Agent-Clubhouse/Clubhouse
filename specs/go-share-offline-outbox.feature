Feature: Deliver locally queued shares after reconnect
  Go keeps the selected destination with each share
  and gives me a way to inspect delivery that needs attention.

  Scenario: Restore an offline share before the computer reconnects
    Given I queued a share with a PDF for the offline Studio Dispatcher
    When I relaunch Go before Studio reconnects
    Then the pending share still shows Studio and the PDF
    When Studio reconnects and its Dispatcher can receive the share
    Then Go delivers it to Studio
    And removes it from pending shares after confirmation

  Scenario: Reconcile a lost reply with the original delivery attempt
    Given Studio accepted a share but Go lost the reply
    And the original delivery can still be verified
    When Go resumes delivery after an interruption
    Then it checks the original attempt for the same conversation
    And Studio receives only one message
    And the pending entry clears when Go confirms delivery

  Scenario: Leave an expired uncertain delivery for review
    Given Go stopped before learning whether Studio accepted a share
    And the original delivery can no longer be verified because its confirmation window expired
    When Go resumes delivery
    Then the share shows that delivery is unconfirmed
    And Go does not post a fresh message
    When I remove the local copy
    Then Go asks me to confirm and explains that delivery may already have happened

  Scenario: Retry a verified rejection only on request
    Given Studio has confirmed that it rejected a share
    When Go resumes delivery
    Then the share remains visible as refused
    And Go makes no new attempt on its own
    When I explicitly retry the share and Studio accepts it
    Then Go delivers the original contents in a fresh attempt
    And the pending share clears after confirmation

  Scenario: Keep queue order for a rate-limited destination after relaunch
    Given I queued two shares for Studio and one for Travel
    And Studio asked Go to wait before trying the first share again
    When I relaunch Go before that wait expires
    Then Travel's share can deliver
    And both Studio shares remain pending in their original order
    When the wait expires and Studio accepts delivery
    Then Studio receives the first share before the second

  Scenario: Retain a share when the selected computer cannot accept its files
    Given a queued share includes a PDF
    And the selected Dispatcher's computer cannot accept file attachments
    When Go tries to deliver the share
    Then the pending entry explains that the computer cannot accept the attachment
    And the Dispatcher receives no partial message

  Scenario: Cancel an untouched offline share
    Given I have a queued share for Studio that has never been attempted
    When I cancel the pending share
    And Studio reconnects
    Then the share no longer appears in pending shares
    And Studio does not receive the message
