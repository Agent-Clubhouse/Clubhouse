Feature: Sealed artifact handoff to the Dispatcher
  An agent hands its work to the Dispatcher as a published artifact, never as a
  folder path. The Dispatcher can show artifacts from agents connected to it. It
  cannot read their folders, publish over their artifacts or use their saved data.

  Scenario: A connected agent's published artifact reaches the Dispatcher's panel, even while that agent sleeps
    Given an agent connected to the Dispatcher has published a report
    And that agent has since gone to sleep
    When the report is handed over by its artifact ID
    Then the Dispatcher receives the exact version, title and owner as untrusted message data
    And no panel changes until the Dispatcher opens the report
    And the Dispatcher's list and panel show the report with the name of the agent that made it
    And the report opens in the same isolated sandbox

  Scenario: An unconnected agent's artifact stays hidden
    Given an agent that is not connected to the Dispatcher has published a report
    When its artifact ID is handed over
    Then the handoff is refused with the same answer as for an ID that does not exist
    And the report is absent from the Dispatcher's list and panel
    And disconnecting an agent hides the artifacts it already shared

  Scenario: Another agent's folder still cannot be published
    Given a report folder in another agent's workspace
    When the Dispatcher tries to publish it by absolute path, by relative path or through a link
    Then every attempt is refused without revealing the path
    And nothing is published

  Scenario: Only the owner can publish a new version or use the saved data
    Given a connected agent's report is in the Dispatcher's list
    When the Dispatcher tries to publish over it, or to list, read or write its saved data
    Then every attempt is refused
    And the report's versions and saved data are unchanged
    And the agent that owns the report can still do all of these
