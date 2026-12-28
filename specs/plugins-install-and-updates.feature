Feature: Plugin installation and updates
  Desktop installs marketplace releases against the listing the person
  reviewed, and keeps an existing release when its replacement is refused.

  Scenario: A marketplace release can be installed after review
    Given a marketplace listing identifies a supported release and discloses its permissions
    And the download matches the listing
    When I choose to install that release
    Then the plugin is installed at the reviewed version
    And it is listed among the installed plugins
    When I check for updates with the same marketplace listing
    Then that same release is not offered as an update

  Scenario: A matching update replaces the installed release
    Given an older plugin release is installed
    And a newer supported release is listed with its permissions
    When I check for plugin updates
    Then the new release is offered
    And the installed release is still the older one
    When I install the update and its archive matches the listing
    Then the new release is installed
    And the update is no longer offered

  Scenario: An update with undisclosed permissions leaves the installed release in place
    Given an older plugin release is installed
    And the marketplace lists a newer release with its permissions
    But the downloaded release declares an additional permission
    When I try to install the update
    Then Clubhouse reports that the release permissions differ from the listing
    And the installed release stays at the older version
    And the update is still listed for retry

  Scenario: An incomplete listing is refused before download
    Given an older plugin release is installed
    And the marketplace offers a newer release without a permissions list
    When I try to install the update
    Then Clubhouse explains what the listing must disclose
    And the release archive is not downloaded
    And the installed release stays at the older version

  Scenario: A release for a different plugin cannot replace the installed plugin
    Given an older plugin release is installed
    And a marketplace update is offered for that plugin
    But the downloaded release identifies a different plugin
    When I try to install the update
    Then Clubhouse reports that the downloaded plugin differs from the listing
    And the installed release stays at the older version
    And the other plugin is not installed
    And the original update is still offered
    When I check again after the marketplace corrects the download
    Then I can still review the update for the installed plugin
