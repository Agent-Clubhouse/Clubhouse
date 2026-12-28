Feature: Voice call session and after-call
  A paired call belongs to the phone and pairing that opened it.
  The phone can return to chat while the computer handles the call's records.

  Scenario: Hanging up from the phone returns directly to chat
    Given my paired phone has connected a call to the Dispatcher
    And the call is showing the conversation as we speak
    When I end the call from the phone
    Then the microphone and call audio stop
    And I return to the Dispatcher's chat without another dismissal
    And the computer ends that call
    When I make a new call from the same chat
    Then it opens a new call
    And the previous call's live transcript is cleared from the call view

  Scenario: Losing paired calling permission ends the current call
    Given my paired phone has an active call
    When the computer turns off calls from paired devices
    Then the computer ends the call and releases its voice session
    And the phone reports that the call ended
    When I close the outcome
    Then I can return to the Dispatcher's chat on the still-paired phone
    When I try to start another call while paired calling is off
    Then the computer refuses it

  Scenario: Another pairing cannot read the ended call's records
    Given my paired phone has ended a call
    And the computer has its transcript and has finished writing a summary
    When the original still-authorized pairing requests the records
    Then the computer returns the summary and the transcript in order
    When a different paired phone asks for those records
    Then the computer returns the same refusal as for an unknown call
    When I pair my original phone again and request the old records
    Then the computer also refuses the request
    And the new pairing has no access to the old call's text

  Scenario: A host end leaves an outcome the caller can dismiss
    Given I am on a live call from Clubhouse Go
    When the computer ends the call
    Then the phone stops using the microphone and playing call audio
    And the call shows its ending outcome
    When I close the outcome
    Then I am back in the Dispatcher's chat
    And the live call and its transcript are no longer shown
    When I continue the conversation by typing
    Then I can send a chat message to the same Dispatcher

  Scenario: The computer can report that the summary is still being written
    Given my paired phone has ended its call
    And the computer is still preparing the summary
    When the original pairing requests the summary from the computer
    Then the computer reports that it is pending
    And no unfinished text is returned as the summary
