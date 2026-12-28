Feature: Chat streaming and queuing
  A conversation shows replies as they arrive and distinguishes messages
  waiting to be sent from messages handed to the agent.

  Scenario: A completed reply replaces its streamed draft
    Given I am watching a running chat turn
    When the agent streams "Checking " and then "the report"
    Then one reply shows "Checking the report" while the turn is active
    When the agent completes the reply with "I checked the report."
    Then that same reply shows "I checked the report."
    And the earlier draft no longer appears

  Scenario: The sent message can appear before the send receipt
    Given two paired devices send messages with identical text to the same running chat
    And I am watching the send from my device in Clubhouse Go
    When the host publishes the conversation entry from the other device
    Then my send still awaits its own confirmation
    When the host publishes the entry for my send before its receipt
    Then Clubhouse Go matches that entry to my send
    When my receipt arrives
    Then my send appears only once in the conversation
    And the receipt does not mark the agent's turn complete

  Scenario: Held helper updates arrive together in their original order
    Given a parent agent is working and Clubhouse is holding helper updates for it
    When two updates are combined for delivery
    Then the parent receives one message with two numbered sections
    And the older update appears first
    And each update keeps its own text

  Scenario: Removing a held message leaves the other queued message intact
    Given a busy agent has two messages waiting in Clubhouse's queue
    When I remove the first message while it is still waiting
    Then only the second message remains in the queue
    And the removed message never reaches the agent
    When the agent is ready for the next message
    Then the second message can leave the queue and enter the conversation

  Scenario: A held message joins the conversation when dispatch begins
    Given a message is waiting in Clubhouse's queue behind an active turn
    When the queue begins sending that message
    Then it leaves the waiting list and Clubhouse Go shows it as sending in the conversation
    When delivery is confirmed
    Then Clubhouse Go shows the message as delivered in the same conversation entry
    And there is no second copy of the message

  Scenario: Interrupting a turn stops the reply from streaming
    Given an agent has written part of a reply
    And the running agent supports interrupting the turn
    When I interrupt the turn
    Then the reply stops streaming
    And the text already written stays in the conversation
    And I can send another message in the same conversation
