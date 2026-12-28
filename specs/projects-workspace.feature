Feature: Projects and the workspace
  Open local folders and reviewed repositories as projects, and return to
  project work after closing it in Clubhouse.

  Scenario: Opening a folder adds it to the workspace
    Given a local folder contains work I want to use in Clubhouse
    And the folder is not open as a project
    When I add the folder as a project
    Then the project appears under the folder's name
    And the project's files remain in the original folder

  Scenario: Two paths to the same folder open one project
    Given I have opened a local folder as a project
    And a symbolic link leads to that same folder
    When I add the folder through the symbolic link
    Then Clubhouse returns the project I already opened
    And the workspace still has one entry for that folder

  Scenario: Closing and reopening restores the project's display settings
    Given I have named and colored a project in Clubhouse
    And the project directory contains work I want to keep
    When I close the project
    Then the project disappears from the workspace
    And the work is still in its directory
    When I add the same directory again
    Then the project shows its saved display name and color
    And the work is still there

  Scenario: Agents appear under the project they belong to
    Given one open project has a sleeping durable agent
    And a second open project has no agents
    When I switch to the second project
    Then the sleeping agent still belongs to the first project
    And no agent appears under the second project

  Scenario: Repository import previews the destination, branch, and commit before creating a checkout
    Given I ask an agent to import a supported GitHub repository into a new directory
    When Clubhouse prepares the import for review
    Then the review identifies the destination, branch, and commit
    And the destination has not been created
    When the review has not been approved
    Then the import cannot create a checkout or register a project

  Scenario: An approved import opens the reviewed repository without starting an agent
    Given I have approved the destination, branch, and commit shown in an import review
    And the repository and destination still match the review
    When the import completes
    Then the reviewed commit is checked out in the approved directory
    And that directory appears as a project
    And the import has created and started no agent
    When the same completed import is retried
    Then it reports the same project without making another checkout

  Scenario: A destination that appears during import approval is preserved
    Given a repository import is awaiting approval for a new directory
    And someone creates that directory and saves a file in it
    When the import proceeds after approval
    Then Clubhouse reports that the destination is no longer available
    And the file is preserved
    And no project is registered by the import
