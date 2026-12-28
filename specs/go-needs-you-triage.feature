Feature: Triage pending decisions in Clubhouse Go
  Needs you brings decisions from paired computers into one place
  and gives me the context to respond to the right request.

  Background:
    Given Go is paired with Studio and Travel

  Scenario: Distinguish pending decisions on different computers
    Given Studio and Travel each have an agent named Reviewer
    And the Studio Reviewer asks for approval
    And the Travel Reviewer asks a question
    When I look at Needs you
    Then I can distinguish the requests by computer and request kind
    When I open the Travel request
    Then I reach the Travel conversation and its question

  Scenario: Find an older pending request outside recent history
    Given a Reviewer's oldest unanswered approval is outside the recent conversation history
    And a newer unanswered question is in the recent history
    When I open Review from Needs you and go to the Reviewer's conversation
    And I choose the older approval from the pending decisions
    Then I can reach the original approval in the conversation
    And the newer question is still available to answer separately

  Scenario: Keep a decision visible until its response is confirmed
    Given a Reviewer has an unanswered approval and a newer unanswered question
    When I respond to the approval and the computer has yet to confirm it
    Then the conversation still shows the approval with "Sending decision…"
    When the computer confirms the response
    Then the approval is no longer pending
    And the newer question is still pending

  Scenario: Undo a queued approval response
    Given an unanswered approval can be answered directly from Needs you
    When I swipe to answer and undo it before it is sent
    Then the computer receives no answer
    And the approval is still available for me to review

  Scenario: Review a replacement request before responding
    Given I swiped to answer an approval that is waiting to be sent
    And the desktop replaced that approval with a changed request
    When the queued answer is due to be sent
    Then Go does not send it for the changed request
    And I can review the current request in its conversation

  Scenario: Show current decisions after returning from chat
    Given I opened a conversation from Needs you
    And the desktop resolved its request while that conversation was open
    When I return to Needs you
    Then the resolved request no longer needs my attention
    And other pending requests remain available
