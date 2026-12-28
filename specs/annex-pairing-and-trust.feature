Feature: Annex pairing and trust
  A controller pairs with the computer I have confirmed.
  The host checks that the controller still holds its current pairing before
  sharing state or accepting work.

  Scenario: A confirmed pairing opens access to the selected computer
    Given I have found a desktop that is accepting pairings
    And I have compared its certificate fingerprint with the one shown on the desktop
    When I pair using its current code over the verified connection
    Then the desktop accepts this controller
    And the next connection using the paired certificate can read the desktop's state
    When I disconnect and come back while the pairing is still valid
    Then I can read that desktop's state again with the same pairing
    And I do not need another pairing code

  Scenario: A different certificate cannot use an existing pairing
    Given a desktop has paired with my controller
    And the original controller can read the desktop's state
    When a connection claims that controller's identity using a different certificate
    Then the desktop refuses access to its state and controls
    And the refusal calls for pairing again
    When the original controller reconnects using its paired certificate
    Then its existing pairing still works

  Scenario: Removing a pairing ends the controller's access
    Given my paired controller is connected to a desktop
    And I can see updates from that desktop
    When the pairing is removed on the desktop
    Then the controller's connection loses access
    And further requests from that controller are refused
    When the controller presents the same pairing again
    Then the desktop still refuses it
    And the controller asks me to pair again instead of continuing to reconnect
    And a controller whose pairing is still valid can continue to use the desktop

  Scenario: An older pairing without a pinned certificate needs to be renewed
    Given the desktop remembers a controller from before pairings pinned its certificate
    And I still have the details for that saved pairing
    When the controller tries to use the saved pairing to connect
    Then the desktop refuses access
    And it tells me to pair the controller again
    And the controller does not treat this as a temporary connection failure
    When I complete a new pairing using a verified connection and a current code
    Then the new pairing can open the desktop's state

  Scenario: A desktop that cannot be reached can be tried again
    Given I have a working pairing with a desktop
    When a connection attempt times out
    Then the desktop is shown as unreachable
    And I can retry using the same pairing
    When the desktop is reachable again and still trusts the pairing
    Then the controller can reconnect without asking me for a new code
