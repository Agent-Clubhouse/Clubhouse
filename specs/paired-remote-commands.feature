Feature: Paired remote commands
  A paired controller sends commands that the selected desktop supports.
  The desktop applies each command to its own current state.
  A refusal leaves the requested operation unperformed.

  Scenario: Only supported commands are available on the paired desktop
    Given two paired desktops advertise different sets of commands
    And one supports chat sends and queue removal
    And the other supports chat sends only
    When I select the desktop that supports both
    Then I can send a message or remove a queued message there
    When I switch to the desktop that supports chat sends only
    Then sending remains available
    And queue removal is unavailable there
    When a request names a command the selected desktop does not recognize
    Then that desktop refuses it before doing any work

  Scenario: A chat command needs an unambiguous request
    Given my controller can send to a chat on the paired desktop
    When a send request leaves out which conversation it belongs to
    Then the desktop refuses the request before delivery
    And no message is added to the chat
    When the request identifies the conversation but has an extra unrecognized instruction
    Then the desktop still refuses the request before delivery
    And the extra instruction does not take effect
    When I send a supported request naming the current conversation with only recognized instructions
    Then the send can be delivered
    And only the valid request reaches the conversation

  Scenario: A chat command cannot change a replacement conversation
    Given I had a conversation open on my controller
    And the agent on the paired desktop has since started a new conversation
    When I send a message using the old conversation
    Then the desktop refuses the message because the conversation has changed
    And the old message is not delivered to the new conversation
    When I refresh and send a message to the current conversation
    Then the desktop can deliver that new send
    And no message from the stale request appears in the chat

  Scenario: The host reports which queued messages it removed
    Given the paired desktop reports two messages waiting in an agent's current conversation
    And one of those messages has already left the queue on the desktop
    And Clubhouse Go still shows that message as queued
    And a third message has since joined the queue
    When the Desktop host receives a single request to remove both originally shown messages
    Then it reports only the message it removed
    And a fresh read shows the third message still waiting
    When I try to remove the message that already left the queue in Clubhouse Go
    Then Clubhouse Go asks the host to remove that one message
    When the host reports that it removed nothing
    Then Clubhouse Go refreshes the conversation
