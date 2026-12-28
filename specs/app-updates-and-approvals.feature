Feature: App updates and approvals
  A person can follow a supported Desktop update on the computer or from
  a paired device and review a restart before it starts.

  Scenario: Checking on a paired device shows download progress without approving a restart
    Given my paired device can control a Desktop that supports remote update checks
    And no newer version is known
    When I check for updates and the Desktop starts downloading a newer release
    Then I can see the progress while the check is still running
    And the current version remains the version running on the Desktop
    When the update is ready
    Then I can see the version ready to install
    And no restart approval was created by the check

  Scenario: A restart requires an explicit choice for the reviewed update
    Given a controlling device offers a request for a ready Desktop update
    And an agent is working
    When I request the update
    Then approval shows the version and the working agent
    And the same Desktop cannot start a second active update request
    When I try to approve without choosing how to restart
    Then I am asked to choose how to restart
    And the update is still awaiting approval

  Scenario: An idle restart can be cancelled while an agent is working
    Given an update approval is pending and an agent is working
    When I choose Restart when idle
    Then the approval is recorded and the update waits
    And the agent keeps working
    When I cancel the request before restart begins
    Then the request is cancelled
    And the Desktop app does not restart for that request

  Scenario: Restart now requires a fresh review when more agents are working
    Given an update approval shows the agents that would be interrupted
    And another agent starts working after the approval opened
    When I choose Restart now
    Then the update request fails and asks me to review a new request
    And the newly working agent is not interrupted by that approval

  Scenario: A remote approval can still require a local installer decision
    Given the ready update uses an installer that may need local authorization
    When I approve the reviewed restart and the installer asks for authorization
    Then authorization must be given at the Desktop
    And the paired device cannot answer the installer prompt
    When installation fails
    Then the request reports the failure and does not silently retry

  Scenario: Reconnecting after a lost approval reply shows the version that actually runs
    Given my device is persistently paired to the Desktop
    And I approved a ready update but the connection closed before I received the reply
    When the same trusted Desktop comes back after a process restart
    Then the paired device can reconnect using the saved pairing
    And the running version shows whether the reviewed version is now running
    And the device does not resend the approval automatically
