Feature: Artifact preview isolation
  Received file offers and published Agent Artifacts use separate preview paths.
  Each preview works from the bytes admitted for that view.

  Scenario: Received HTML remains readable as Source
    Given a verified received file contains HTML with an inline script
    When I inspect it on Desktop
    Then I see the original HTML as text
    And rendered HTML preview is unavailable
    And the script does not run
    When an authorized phone requests the same received-file preview
    Then the host returns the HTML as text

  Scenario: HTML in a received text file remains inert
    Given a verified received file is named notes.md
    And a Markdown heading is followed by HTML markup
    When I preview the file
    Then I see the original text including the markup
    And the preview does not render that markup

  Scenario: A received ZIP preview shows a listing without unpacking it
    Given a verified received ZIP contains entries in nested folders
    When I inspect its preview
    Then I see entry names and sizes
    And opening the listing extracts no files
    And I can leave without choosing a destination

  Scenario: A Desktop artifact view reads the sealed copy
    Given a published Agent Artifact has a page and a companion stylesheet
    And the original stylesheet changed after publication
    When I open the published version in an admitted Desktop artifact view
    Then the page receives the stylesheet as it was published
    And the edited stylesheet requires a new published version

  Scenario: One artifact view cannot retrieve another version's resource
    Given two versions of a published Agent Artifact have the same companion filename
    When an admitted Desktop artifact preview requests that filename from the other view
    Then the request is refused
    And the current preview can still read its own copy

  Scenario: Clubhouse Go loads an artifact from its verified resources
    Given the paired host offers a published Agent Artifact version with a page and a stylesheet
    When I open that version on Clubhouse Go
    Then its bundled stylesheet is available to the page
    And a file outside the verified version is unavailable to the page
    And the page does not receive the connection credentials

  Scenario: A retired received-file read does not publish its content
    Given a verified received-file preview read is in progress
    When its authorization is withdrawn before the read completes
    Then the preview is refused
    And the returned result contains no file content
