Feature: Quota failover safety and recovery
  A quota Action can move a chat agent only while it can safely preserve queued work.
  When a move fails partway through, the result explains which roles recovered.

  Scenario: Mid-turn failover requires the current model group to be capped
    Given a durable chat agent is in the middle of a turn
    And an eligible fallback and lossy handoff are authorized
    When a different model group's quota is exhausted
    Then failover refuses to interrupt the turn
    When the agent's own model group is exhausted
    Then failover may start a fresh conversation on the fallback
    And it carries the agent's queued message into that conversation

  Scenario: A pending decision or tool call blocks a move even at the limit
    Given the running chat agent has exhausted its current model's quota
    And the Action is allowed to move it to an eligible fallback
    When the Action runs while a permission decision or question is pending
    Then it reports that the decision is still pending
    When the Action runs with no pending decision but a tool call still running
    Then it reports that the tool is still running
    And the conversation, provider and queued work remain in place in both cases

  Scenario: A Dispatcher with shared models must be targeted as both roles
    Given the Dispatcher shares its provider across work and chat
    And the Action targets only the work role
    When I preview the move or run the Action
    Then the result asks me to select both roles or choose models separately
    And neither role is stopped or moved

  Scenario: Both Dispatcher roles stop before either provider is changed
    Given both shared Dispatcher roles are running with different queued messages
    And an authorized Action targets both roles with an eligible fallback
    When the move succeeds
    Then both original conversations stop before either provider changes
    And each role starts its own fresh conversation on the fallback
    And each receives its own queued message with its own handoff

  Scenario: A stop refusal restores the Dispatcher role that already stopped
    Given both Dispatcher roles are running and have queued work
    When the work role stops and the chat role refuses to stop because a decision arrives
    Then the move fails before either provider changes
    And work resumes its original conversation with its queued message
    And chat continues in its original conversation with its queue intact

  Scenario: A stop timeout preserves both Dispatcher queues
    Given both Dispatcher roles are running with separate queued messages
    When work stops but stopping chat times out
    Then the move fails before either provider changes
    And work resumes its original conversation with its queued message
    And a chat role that already exited resumes with its queued message
    And if chat is still running, the run reports that chat did not finish stopping and keeps its message saved

  Scenario: A failed first provider write restores both original conversations
    Given an authorized move stops both Dispatcher roles and saves their queued work
    When saving the first provider change fails
    Then the run reports the write failure
    And each role resumes on its original provider and conversation
    And each receives its own queued message

  Scenario: A failed second provider write recovers each role from its saved provider
    Given an authorized move stops both Dispatcher roles and saves their queued work
    When the work role's provider change is saved but the chat role's write fails
    Then the run reports the partial failure
    And work starts a fresh conversation on the saved fallback with its queued message
    And chat resumes its original conversation with its queued message

  Scenario: One failed restart leaves its handoff pending and the other role still restarts
    Given both Dispatcher provider changes have been saved
    When the work role fails to start on the fallback
    Then the run reports which role could not restart
    And work keeps its handoff and queued message for a later wake
    And chat starts a fresh conversation on the fallback with its own queued message

  Scenario: A failed rollback restart preserves the affected role's queued work
    Given a write failure leaves both stopped Dispatcher roles on their original providers
    When the work role fails to resume its original conversation
    Then the result reports that work could not be restarted and its messages are saved
    And chat resumes its original conversation and receives its own queued message
