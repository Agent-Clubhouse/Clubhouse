Feature: Context, turn and compaction telemetry
  As a person running agents in Clubhouse
  I want to inspect recent context usage and observed compaction
  So that I can understand how my agents use their context windows

  Scenario: Local collection works without telemetry export
    Given logging is enabled and I have no enabled telemetry destination
    When a chat session starts and finishes a turn
    Then its context records are available in the local JSONL file
    And Clubhouse makes no outbound export request for the records

  Scenario: Unknown usage remains unknown
    Given the provider reports no context capacity or turn usage
    When the chat finishes a turn
    Then the local record contains null for each missing provider value
    And a telemetry export omits the corresponding attributes

  Scenario: Lifecycle events describe observed sessions and turns
    Given my agent has an active chat session
    When Clubhouse takes a periodic reading and the agent completes a turn
    Then the local file records the reading and one idle turn record
    When the provider confirms a compaction without reporting its cause or new usage
    Then the compaction includes the last known usage before compaction
    And the trigger and post-compaction usage remain unknown
    When I clear the conversation and the agent later sleeps
    Then Clubhouse records a clear with a reset session age and a sleeping snapshot

  Scenario: Rotation limits retained local records
    Given the local context file is near its size cap
    When the next record will exceed the cap
    Then Clubhouse rolls the file into a bounded set of archives
    And prunes expired archives

  Scenario: Context records carry only sanitized metadata
    Given a chat contains prompts, tool results, a working directory, and a native session identifier
    When Clubhouse records context usage
    Then the records contain none of that content
    And Clubhouse identifiers are represented by salted hashes

  Scenario: Only a configured and consented destination receives the event
    Given I have configured and enabled a telemetry destination
    When I leave telemetry export consent unset
    Then the destination receives no context events
    When I grant consent and finish a turn
    Then the destination receives a standard context snapshot event with allowlisted attributes
