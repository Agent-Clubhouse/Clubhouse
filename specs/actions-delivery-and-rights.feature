Feature: Action delivery and rights
  An unattended Action delivers through its owner's permissions and records
  the result of each step it attempts.

  Scenario: A sleeping local recipient requires unattended wake permission
    Given an Action owner may message a connected local agent
    And the recipient is asleep
    And waking that agent is set to Ask first
    When the Action runs
    Then the message step fails and the history explains the wake refusal
    And the agent stays asleep and receives no message
    When the owner is granted permission to wake the agent and the Action runs again
    Then the agent wakes with the message as its first task
    And the history records the successful wake and delivery

  Scenario: A busy chat recipient can queue a message without wake permission
    Given an Action owner may message a connected local chat agent
    And the recipient is awake and working on a turn
    And the owner does not have unattended wake permission
    When the Action sends a message for the next turn
    Then the chat queue accepts the message and identifies it as coming from the Action
    And the history reports that the message was queued
    And the Action does not wake the agent

  Scenario: Revoking message permission takes effect on the next run
    Given an agent saves an Action that messages a connected agent
    And the recipient is awake
    When the owner's message permission changes to Ask first
    And someone requests Run now
    Then the run fails with the permission reason
    And the recipient receives no Action message

  Scenario: An authorized remote message is accepted through the Annex queue
    Given an Action owner is connected to a durable agent on a paired computer
    And the connection and the owner's grant allow messages
    When the Action sends a message and Annex accepts it into its queue
    Then the run history reports queued remote delivery
    And the Action makes no local wake attempt

  Scenario: A failed delivery stops the steps that follow it
    Given an Action first messages an agent and then sends a desktop notification
    And the message cannot be accepted by the recipient
    When the Action runs
    Then the history records the message step's failure
    And the desktop notification step does not run

  Scenario: A notification disabled in preferences does not fail the Action
    Given an Action contains a desktop notification
    And desktop notifications are disabled
    When the Action runs
    Then no desktop notification appears
    And the step result explains that notifications are disabled
    And the Action finishes successfully
