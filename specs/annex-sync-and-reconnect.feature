Feature: Annex sync and reconnect
  A paired controller uses the host's snapshot and recent changes to stay current.
  A gap in those changes calls for a fresh view of the affected state.

  Scenario: A paired controller can start from the shipped snapshot format
    Given a controller is paired with a desktop
    And the controller understands the shipped snapshot format
    When the controller opens a connection without asking for a specific version
    Then the host sends the shipped format
    And the controller can use that snapshot as its starting point
    And the snapshot describes the current projects and agents
    When a connection opens again with the same pairing
    Then the controller can use the same format with the latest state

  Scenario: A reconnect that needs a fresh snapshot catches up in order
    Given I lose the connection to a paired desktop
    And projects or agents change while I am away
    And the controller has no valid position from which to resume
    When I reconnect and the desktop prepares the current snapshot
    And more updates arrive while that snapshot is being prepared
    Then the snapshot supplies the starting state for this connection
    And updates after its starting point are applied in order
    And a change already represented in the snapshot does not appear twice
    When subsequent live updates arrive
    Then they continue from the recovered position

  Scenario: A gap in retained updates requires a fresh view
    Given I have a saved position from a connection to a paired desktop
    And the desktop has already discarded updates after that position
    When the controller asks the desktop to replay from that position
    Then the desktop reports that it cannot fill the gap
    And the controller refreshes the affected state instead of treating the gap as empty
    When the controller catches up from the fresh view
    Then live updates continue from a current position

  Scenario: A canvas omitted from a snapshot is still unknown
    Given the desktop has a project canvas and other project state to share
    And including the canvas would make the desktop snapshot too large
    When the host sends a snapshot with the canvas omitted to fit
    Then the controller can use the included project state
    And the missing canvas does not count as an empty or deleted canvas
    When I fetch that project's canvas from the same desktop
    Then the fetch supplies the current canvas state
    And a confirmed empty canvas can be distinguished from a canvas that still needs fetching

  Scenario: A phone snapshot leaves canvas reads to a separate request
    Given a paired phone connects to a desktop with a project canvas
    When the phone receives the desktop's snapshot
    Then it can read the included project state
    And the absent canvas is expected as part of the phone's snapshot format
    When an authorized controller asks that desktop for the project's canvas separately
    Then the desktop can return the current canvas state
