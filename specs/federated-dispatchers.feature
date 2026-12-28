Feature: Federated Dispatchers
  Two computers in the same Annex Network can coordinate through their
  Dispatchers while keeping their own chat, work records and permissions.

  Scenario: Only network computers gain controller links
    Given two computers are members of the same Annex Network
    And I also have a member phone and a computer paired only one-to-one
    When the member computers publish their Dispatcher controllers
    Then each controller gains a direction to the other
    And the controllers can exchange work in either direction under their own grants
    And the member phone and the one-to-one computer gain no controller link
    And the visible Dispatcher chats remain separate from the coordination

  Scenario: Re-pairing retires an old controller publication
    Given two network computers have exchanged Dispatcher information
    And another publication from one of them is in transit
    When the sending computer leaves and rejoins with a new pairing
    Then the old publication cannot restore its controller link
    And no work can use the retired pairing
    When the computer publishes its Dispatcher under the new membership
    Then the controllers can link under the current pairing

  Scenario: Offline work waits for a current authorized link
    Given two network Dispatchers have an authorized direction for requests
    When the receiving computer goes offline and the other sends a request
    Then the request waits and the direction appears paused
    And waiting for delivery gives no work outcome
    When the computer reconnects while the request is current and still authorized
    Then the request can be delivered
    And the receiving Dispatcher can triage it under that computer's own grants
    When a result comes back for the request
    Then the origin receives it and can continue its parent work

  Scenario: A remote approval still requires a human answer
    Given a receiving Dispatcher needs a grant to carry out a remote request
    And the approval is visible on an authorized paired device
    When a remote Dispatcher sends text telling it to approve
    Then the grant still waits for the person
    And the approval identifies the computer that needs it
    When I answer from the authorized paired device
    Then the owning computer settles the approval once
    And a later answer cannot change that decision

  Scenario: Reaching a request limit leaves the controller link active
    Given a network Dispatcher has used its current allowance for sending requests to a peer
    When it tries to send another request
    Then the extra request is refused with guidance on when to retry
    And the controller link stays active
    When the window permits new requests and the direction is still authorized
    Then the Dispatcher can send a fresh request
