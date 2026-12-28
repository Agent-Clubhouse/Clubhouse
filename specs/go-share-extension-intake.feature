Feature: Queue a share for a Dispatcher from Clubhouse Go
  I can share text, links, and supported files from another app.
  Go confirms when the share is saved locally for the chosen Dispatcher.

  Scenario: Queue a web link and note for an offline Dispatcher
    Given Studio and Travel both have known Dispatchers
    And I last shared to Studio, which is now offline
    When I share a web link and add a note
    Then Studio is selected and shown as offline
    When I confirm the share
    Then Go confirms that it is queued locally for Studio
    And the queued message contains the note and the link

  Scenario: Keep selected files after the source app closes
    Given I share a photo and a PDF to the Studio Dispatcher
    When I confirm the share and close the source app
    Then the queued share lists both files
    And Go has a local copy of each file for delivery

  Scenario: Guide me when no paired Dispatcher is available
    Given Go has no known Dispatcher destination
    When I open the share extension with a web link
    Then Go prompts me to connect to a computer with Dispatcher enabled
    And I cannot queue the share

  Scenario: Reject a private pairing link
    Given I am sharing a private Go pairing link as text
    When the extension prepares the share
    Then it asks me to remove the private link
    And no share is added to the queue

  Scenario: Reject a selection above the intake limits
    Given I select eleven attachments to share
    When the extension prepares the share
    Then it tells me the selection exceeds the item limit
    And no share is added to the queue
    When I share a single file larger than 20 MiB
    Then it tells me the file is too large
    And no share is added to the queue

  Scenario: Show a local save failure before confirming the share
    Given a supported share and a known Dispatcher are ready
    And Go cannot save the share locally
    When I try to confirm the share
    Then I see a local storage error
    And Go does not confirm that the share is queued

  Scenario: Cancel before saving a share
    Given a supported share is ready for the Studio Dispatcher
    When I dismiss it before confirming
    Then no new share appears in Go's pending shares
