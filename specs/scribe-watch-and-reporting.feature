Feature: Scribe watch and reporting
  Ask the Dispatcher to observe work for a set time and report what matters.

  Scenario: A held Scribe start gets its full watch time on approval
    Given starting a helper requires my approval
    When I ask the Dispatcher to start a Scribe for one hour
    Then I am asked to approve a helper start
    And the watch does not start while approval is pending
    When I approve it twenty minutes later
    Then the Scribe starts with an hour of watch time from approval

  Scenario: A Scribe can read only its selected agents
    Given a Scribe is watching one of two local durable agents
    And the Dispatcher can read both agents
    When the Scribe checks what it can do through its watch
    Then it can read the watched agent's status and output and check reachability
    And the watch offers it no way to message, wake, clear, or compact that agent
    And it has no watch connection to the other agent

  Scenario: A watch loses a connection when the Dispatcher loses read access
    Given a Scribe is watching two local agents the Dispatcher may read
    When the Dispatcher loses permission to read one of the agents
    Then the Scribe loses its watch connection to that agent
    And it can still read the other watched agent

  Scenario: A project watch follows changes in project membership
    Given a Scribe is watching a project and the Dispatcher may read its agents
    When one durable agent joins the project and another leaves
    Then the watch includes the agent that joined
    And its connection to the agent that left is removed

  Scenario: A stall alert can reach the Dispatcher while the Scribe is stuck
    Given a Scribe is watching a local agent with stall alerts enabled
    And the Scribe has stopped responding
    When the watched agent reaches the configured stall threshold
    Then the Dispatcher receives the alert without waiting for the Scribe's next report

  Scenario: A Scribe appends dated notes with secrets removed
    Given a Scribe already has a note about the work
    When it adds a second note containing a recognizable credential
    Then both notes appear in order in its notes file
    And each note shows the time it was added
    And the credential is removed from the new note

  Scenario: Ending the watch removes its access and keeps its notes
    Given a Scribe has a scheduled check, watch connections, and a notes file
    When its watch reaches the end time
    Then its scheduled check and watch connections are removed
    And the Scribe is removed from the running list
    And its saved notes remain available
