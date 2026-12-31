Feature: HTML Preview and Source
  Ordinary HTML files can be read as text or opened in an isolated preview.
  Desktop and Clubhouse Go enforce preview restrictions on their own devices.

  Scenario: HTML filenames are recognized regardless of case
    Given an ordinary file is named Report.HTM
    And another file is named report.html.txt
    When I open each file
    Then Report.HTM offers HTML Preview and Source
    And report.html.txt is treated as a text file

  Scenario: A link to an HTML line opens Source on Desktop
    Given a link to a line in a saved HTML file
    When I follow the link on Desktop
    Then I start in Source at the requested line
    And I can read the original text without running the page there
    When I switch to Preview
    Then the preview uses the loaded file

  Scenario: An inline report renders with remote resources blocked by default
    Given an ordinary HTML report has inline styles, an inline script, and a public remote image
    When I open Preview on Desktop or Clubhouse Go
    Then the report's inline styles and script can render its content
    And its public remote image is initially blocked
    And Clubhouse Go keeps remote content blocked throughout the sandboxed preview
    And Desktop offers a choice to load remote content for the open view
    And I can return to the original Source

  Scenario: Desktop loads bounded companions for a saved local HTML file
    Given the saved local HTML snapshot matches its authorized file
    When I open Preview on Desktop
    Then allowed sibling scripts, styles, images, and data can load within the opaque-origin guest
    And remote requests still require consent
    And agent-scoped and unsaved snapshots have no local companion access

  Scenario: Desktop remote consent applies to the open view
    Given a Desktop HTML preview with public remote enhancements is blocked by default
    When I choose Load remote content without remembering the choice
    Then the public resources can load inside the isolated preview
    And forms and popups are still blocked
    When I close and reopen the file
    Then remote resources are blocked again

  Scenario: Desktop can revoke a remembered preview choice
    Given I remembered remote content for a file in Desktop
    And a second project has a file with the same name
    When I open the files
    Then only the remembered file can load remote content by default
    When I revoke the remembered choice in Settings
    Then that open preview returns to blocked mode
    And its Source is still available

  Scenario: Desktop keeps Source when the preview exceeds its budget
    Given a Desktop preview can establish an isolated renderer
    When it exceeds the preview's resource budget
    Then Desktop retires the preview and reports why it is unavailable
    And I can still read Source and use the rest of Desktop

  Scenario: Clubhouse Go keeps Source when the preview stops responding
    Given an HTML file is open in Preview on Clubhouse Go
    When the isolated page stops responding past the preview deadline
    Then Clubhouse Go stops the preview and reports why
    And I can still open Source and read the loaded text

  Scenario: Full view requires an explicit choice each time
    Given an HTML preview offers an action to open full view
    When I read the warning and choose full view
    Then the page opens outside the preview sandbox
    When I return and reopen the preview
    Then opening full view again requires another choice
