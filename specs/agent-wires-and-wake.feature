Feature: Agent wires and wake
  A wire lets one agent reach another with the tools allowed in that direction.

  Scenario: A saved wire is available before I open its canvas
    Given two durable agents are connected by a saved wire on the app-wide canvas
    When Clubhouse relaunches and I start the sending agent without opening the canvas
    Then the sender can see its connection to the receiver
    And the sender has the tools allowed by that wire

  Scenario: A new wire offers delivery and wake in its own direction
    Given two durable agents have no previous connection to each other
    When I draw a wire from the first to the second
    Then the first can read status and output and send messages and files through the wire
    And Wake it is on for that direction
    And clearing and compacting the receiver are off
    And the second agent gains no connection back to the first

  Scenario: Turning Wake it off leaves messaging and the reverse direction available
    Given two local durable agents can message and wake each other
    When I turn off Wake it from the first agent to the second
    Then the first agent can still message the second while it is running
    And the first agent cannot wake the second through that wire
    And the second agent can still wake the first through the reverse wire

  Scenario: A saved wake choice survives restoring an older canvas wire
    Given a wire had Wake it on when I drew it
    And I have since saved Wake it off for that direction
    When Clubhouse restores the canvas and binds the wire again
    Then Wake it is still off for that direction
    And reloading the canvas leaves my saved choice in effect

  Scenario: Wake it still requires the sender's wake permission
    Given a sleeping durable agent has an incoming wire with Wake it on
    And the sender's wake permission for that receiver is Ask first
    When the sender asks to wake the receiver
    Then Clubhouse asks for approval and the receiver stays asleep
    When I decline
    Then the receiver stays asleep
    When I turn the sender's wake permission off and the sender tries again
    Then Clubhouse refuses the wake

  Scenario: Messaging a sleeping agent leaves its session asleep
    Given a local durable agent other than the Dispatcher is asleep with a resumable saved session
    And an incoming wire permits messaging and waking that agent
    When the sender tries to send a message through the wire
    Then Clubhouse reports that the receiver is sleeping
    And the message does not start the receiver
    When the sender wakes the receiver with an authorized first message
    Then the receiver resumes its saved session at its own Access level
    And it receives the first message with the sender identified
    And later status checks show the receiver running
