Feature: Dispatcher delegation
  Ask the Dispatcher to arrange work and follow the request in its conversation.

  Scenario: Repeating a request already under way does not delegate it twice
    Given the Dispatcher is working on my request to review a change
    When I submit the same work request again in Dispatcher chat
    Then the Dispatcher keeps tracking the original request
    And no second assignment is sent for it

  Scenario: A question keeps the request open until it is answered
    Given the Dispatcher is working on a request
    When the Dispatcher asks me a question about that request
    Then the request shows that it is waiting for me
    When I answer and the Dispatcher reports a result for that request
    Then the result is attached to the original request
    And the request is complete

  Scenario: A retry carries forward the steps already done
    Given the Dispatcher has reported a finished step for a request
    And the request fails before it has an answer
    When I retry the request
    Then the Dispatcher receives the same request with that step listed as already done
    And the retry is tracked under the original request

  Scenario: A quiet request times out before one with delegated work
    Given a Dispatcher turn ended without answering either of my two requests
    And the Dispatcher reached an agent for only the first request
    When ten minutes have passed since the turn ended without an outcome
    Then the request with no agent reached times out
    And the delegated request stays under way
    When two hours have passed since I handed the delegated request to the Dispatcher
    And there is still no outcome for it
    Then it also times out and can be retried

  Scenario: A request is still shown as working between Dispatcher turns
    Given the Dispatcher has handed my request to an agent
    When the Dispatcher's own turn ends before the agent reports back
    Then the Desktop still shows the Dispatcher as working on my request
    When an answer closes the request
    Then that request no longer makes the Dispatcher appear to be working

  Scenario: The Dispatcher preserves the tools I set on an agent link
    Given the Dispatcher made a two-way link between two connected durable agents
    And I have since edited the tools on one direction
    When the Dispatcher tries to replace the tools on both directions
    Then Clubhouse refuses the change
    And my chosen tools are still in effect
    And the reverse direction keeps its existing tools

  Scenario: Lowering a helper cap keeps the helpers already working
    Given a connected orchestrator has three running helpers
    When the Dispatcher lowers its helper cap to two with permission
    Then the Dispatcher is told that the orchestrator is over the cap
    And the three helpers keep working
    And new helper starts are refused while the count is at or above the cap
