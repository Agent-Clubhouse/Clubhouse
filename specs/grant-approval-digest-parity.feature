Feature: Reviewed approvals and their digests
  Some requests show a full review before I answer. The device I answer on
  sends back a digest of exactly what it showed me. Allow counts only for that
  review. Decline is always available, because it approves nothing.

  Scenario: Every reviewed request has one digest on every device
    Given a waiting request to delete agents, create a group project, run a browser expression, change a permission, import a repository, create an agent, or change a connection
    When the computer and a paired phone each work out the digest of the review
    Then both get the same digest
    And the order in which the review's fields arrive makes no difference
    And slashes in paths and addresses are kept as they are
    And a request with no arguments or extra details gives the same digest on both
    And a deletion marked as a plain delete has the same digest as one with no mark
    But a deletion that saves a patch first has a different digest

  Scenario: Allow counts only for the exact review I saw
    Given a reviewed request is waiting
    When I allow it without a digest
    Then the computer refuses and the request keeps waiting
    When I allow it with the digest of an earlier version
    Then the computer refuses and the request keeps waiting
    When I allow it with the digest of the current review
    Then the request is allowed once and stops waiting
    And the same rules hold when a phone answers through another paired computer

  Scenario: Decline works without a digest or with an old one
    Given a reviewed request is waiting
    When I decline it from a device that sends no digest
    Then the request is declined and stops waiting
    And nothing it asked for happens
    When I decline another one with the digest of an earlier version
    Then that request is declined too
    And only a person's own screen can decline it, never an agent

  Scenario: Older devices and requests without a digest keep their own rules
    Given a deletion that saves a patch, a permission change and a file offer are waiting
    When a device that cannot show one of them lists the requests
    Then it sees that the request waits, with no answers to choose
    And the computer refuses any answer that device sends for it
    When a device that can show them lists the requests
    Then it is offered Allow and Decline for each
    And accepting a file offer needs no digest and is refused if one is sent
    And declining a file offer works either way
    And a request to view connections is allowed or declined without a digest

  Scenario: Reviews lead with readable facts
    Given a request is waiting on this computer or a paired one
    When I open it
    Then I first read what it asks, its description and its reason
    And every reviewed fact follows as a readable field
    And the raw JSON stays closed behind "Inspect raw JSON"
    But a browser script, and any request text that is not readable JSON, is always in view

  Scenario: Raw JSON opens without changing the review
    Given a request with raw JSON is waiting
    When I choose "Inspect raw JSON"
    Then I see the exact JSON it was sent with
    And the digest for Allow is the same as before
    And Decline still needs no digest
    When the next request takes its place
    Then its raw JSON is closed
