Feature: File and gallery previews
  A preview lets me inspect a file where I found it.
  Clubhouse Go can also page through images offered together.

  Scenario: An image is recognized from its contents
    Given a verified received file has a PDF name but contains a PNG image
    When I preview the file
    Then I see the image
    And the preview reports that the contents disagree with the name
    And the original name stays visible

  Scenario: A large PDF returns only file information to a phone
    Given a verified received PDF exceeds the phone's preview size limit
    When an authorized phone requests its preview from the host
    Then the host returns its name and size with a preview limit explanation
    And no partial PDF is delivered

  Scenario: A text preview ends at a complete character
    Given a verified received text file has a multibyte character across the preview limit
    When I open its preview
    Then I see the text up to the last complete character
    And the preview indicates that more text exists
    And no replacement character is added at the cutoff

  Scenario: The host prepares an unstaged offer only from Desktop
    Given a received file is waiting on Desktop without a verified preview copy
    When an authorized phone requests its preview from the host
    Then the host reports that the preview is not ready
    And viewing the offer starts no transfer
    When a person previews it on Desktop and verification completes
    Then the host can deliver the prepared preview to the phone

  Scenario: The gallery starts at the image I opened
    Given a Clubhouse Go message offers three images together
    When I open the second image
    Then the gallery opens at image two of three
    When I go to the next image
    Then I see image three of three
    And there is no next image past the end

  Scenario: Zoom keeps the current gallery image selected
    Given a Clubhouse Go gallery shows the middle of three images
    When I zoom into that image
    Then the gallery stays on that image while I pan
    And paging is unavailable while zoomed
    When I return to the unzoomed image
    Then I can move to the previous or next image again

  Scenario: Preview preparation stops at the staging limit
    Given a received offer is larger than the preview staging limit
    When I inspect the offer's preview information
    Then I see the offered name and size with a staging limit explanation
    And the file has not been read to determine its type
