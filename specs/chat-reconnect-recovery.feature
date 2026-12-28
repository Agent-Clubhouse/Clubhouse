Feature: Chat reconnect recovery
  Clubhouse Go recovers entries and decisions missed while offline.
  When replay cannot fill the gap, it refreshes the open conversation.

  Scenario: Reconnecting refreshes the host and the open conversation
    Given I lose the connection with a conversation open in Clubhouse Go
    And the host is still running the same conversation
    And I have already read the user message that started the turn
    When the agent finishes a reply while I am disconnected
    And Clubhouse Go reconnects after the missed events are no longer available for replay
    Then Clubhouse Go refreshes the host snapshot, conversation history, and pending interactions
    And the conversation shows the completed reply and the agent's current state
    And the user message that started the turn is still shown once

  Scenario: A live reply and its recovered history entry appear once
    Given Clubhouse Go is recovering an open conversation
    When a live reply arrives while the history refresh is still in progress
    And the refreshed history includes the same reply
    Then the reply appears once in the conversation
    And subsequent replies appear in order after it

  Scenario: A pending question can predate the recovered history page
    Given an agent asked two questions before the newest conversation page
    And one question was answered on the host before Clubhouse Go reconnected
    When I return to the conversation after reconnecting
    Then the unanswered question is available to answer
    And the answered question is no longer offered as pending
    When the remaining question is answered on the host
    Then Clubhouse Go clears it from the pending interactions

  Scenario: A conversation keeps its latest entries when switching sessions
    Given the agent has started a new conversation
    When Clubhouse Go reopens the agent's chat
    Then it shows the current conversation
    And entries from the old conversation stay in its own history
    And old pending questions are not offered in the new conversation

  Scenario: Earlier pages keep a saved conversation in order
    Given a saved session has more history than its newest page can show
    When I open that session in the Clubhouse Go conversation archive
    Then the archive shows the newest page of that session
    When I load an earlier page
    Then its older entries appear before the newest page in chronological order
    And each reply appears only once in the archived transcript

  Scenario: Ending a session clears its outstanding interactions
    Given the last chat session had an unanswered question and a pending approval
    When the session ends while Clubhouse Go is offline
    And I reopen that session after reconnecting
    Then the session is available as history
    And neither interaction can still be answered
