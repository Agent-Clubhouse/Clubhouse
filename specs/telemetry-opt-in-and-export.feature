Feature: Telemetry opt-in and export
  Each installation controls its own telemetry export. A paired connection
  can help correlate diagnostics across installations.

  Scenario: Telemetry export is off before consent
    Given I have a fresh installation
    When I use the app without opting into telemetry export
    Then no telemetry destination is sending data
    And a paired installation's choice does not opt this installation in
    When I open the telemetry settings
    Then I can see whether export is enabled

  Scenario: Local diagnostics can be collected without a remote destination
    Given I have not opted into remote telemetry export
    When I enable local diagnostic recording
    And I use an operation covered by that recording
    Then a local diagnostic record is available for inspection
    And recording alone does not send it to a remote destination

  Scenario: A configured destination needs consent before sending
    Given a Desktop installation has details for a telemetry destination
    But the person has not consented to telemetry export
    When the app starts
    Then it does not send telemetry to that destination
    When the person gives consent and enables the destination
    Then that installation can send supported telemetry to the confirmed destination

  Scenario: A supported paired connection can correlate diagnostic activity
    Given a paired device and Desktop support connection tracing
    When they negotiate tracing for the authenticated connection
    Then supported operations can be associated with the same connection
    And the tracing exchange does not enable telemetry export on either installation
    When the Desktop does not support the tracing exchange
    Then the device can still use the paired connection

  Scenario: A paused destination stays off until export is resumed
    Given a Desktop has consent and an enabled telemetry destination
    And the app has paused export until its settings can be confirmed
    When the app starts with export still paused
    Then ongoing app activity does not send telemetry to that destination
    And I can still choose whether to keep local diagnostics
    And resuming export requires a separate choice

  Scenario: Connection diagnostics use identifiers for the current connection
    Given a paired device and Desktop have negotiated tracing
    When the device reconnects and negotiates tracing again
    Then the new connection can be distinguished from the earlier connection
    And the correlation values identify the connection and participating app instances
    And they do not contain the person's account details or the computer's name
    And each installation still controls its own export
