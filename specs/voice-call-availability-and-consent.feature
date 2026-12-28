Feature: Voice call availability and consent
  A paired device checks whether a computer's Dispatcher can take a call.
  The person reviews the current disclosure before the call can start.

  Scenario: A desktop-only provider leaves Call visible with a reason
    Given the computer has Voice and paired calls enabled
    And its Dispatcher is available
    And the computer has selected Azure Voice Live
    When Clubhouse Go checks whether that Dispatcher can take a call
    Then Call is visible but disabled
    And the phone says that the computer's voice provider cannot take calls from other devices
    When the computer switches to an eligible provider with its credentials configured
    And Clubhouse Go checks again
    Then Call is available for that Dispatcher

  Scenario: Re-pairing requires a fresh voice availability check
    Given Clubhouse Go has a recent answer that a computer's Dispatcher can take calls
    And another check on that pairing is still waiting for an answer
    When I pair with the same computer again
    Then the earlier answer no longer makes Call available
    When the response to the old check arrives
    Then it does not restore Call
    When the current pairing gets an eligible answer
    Then Call becomes available again

  Scenario: The current disclosure is required before a paired call starts
    Given the Dispatcher can take calls from my paired device
    And I have accepted only an older version of the disclosure
    When I choose Call
    Then I see the current disclosure
    And no call starts and no microphone audio is sent
    When I dismiss the disclosure
    Then I return to chat
    When I choose Call again and accept the disclosure
    Then the phone can request microphone access and connect the call
    But the host refuses a start request that still presents the older version
    And that request opens no voice session

  Scenario: Spoken approval on a paired call leaves the decision waiting
    Given I am on a one-to-one call from a paired device
    And the Dispatcher has a permission request waiting for me
    And spoken approvals are enabled on the computer for eligible local calls
    When I say yes to the request on the paired call
    Then the permission request stays open
    And no grant is added from my speech
    When I answer the request in an authorized Clubhouse view
    Then the host applies that answer to the waiting request
    And the request is no longer waiting

  Scenario: Declining microphone access leaves the call disconnected
    Given the current disclosure is accepted and the Dispatcher can take calls
    When I choose Call and decline microphone access
    Then the phone explains that microphone access is required
    And no call connects
