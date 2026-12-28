Feature: Project links across computers
  Link corresponding projects on paired computers to organize them together
  while each computer keeps its own checkout.

  Scenario: A matching repository suggests a link
    Given Atlas is open on this computer and Atlas Copy is open on a paired computer
    And both projects have the Git origin https://github.com/example/atlas
    And I have made no link decision for the pair
    When both projects are available in the workspace
    Then Clubhouse suggests linking Atlas and Atlas Copy
    And the projects remain separate until I choose Link
    When I choose Link
    Then the projects appear together and the suggestion goes away

  Scenario: Keep separate persists until I explicitly link the pair
    Given Clubhouse suggests linking two projects on paired computers
    When I choose Keep separate
    And the same projects become available again after reconnecting
    Then the pair stays separate and the suggestion stays hidden
    When I explicitly link those projects
    Then the projects appear together

  Scenario: Linking leaves each checkout on its own computer
    Given two paired computers have checkouts with different local edits
    When I link their projects
    Then Clubhouse groups the two project entries
    And each checkout keeps its path, files, and local edits
    And each agent still belongs to its original project and computer

  Scenario: Projects with the same name retain separate computer identities
    Given paired computers each have a project named Site
    And a third project is also named Site
    When I link the two selected copies
    Then the linked group contains the chosen project on each computer
    And the third project stays separate

  Scenario: A late copy of an old link does not undo an unlink
    Given projects are linked across two paired computers
    And one computer goes offline
    When I unlink the projects on the available computer
    And the other computer reconnects with the earlier link
    Then the projects are shown separately after synchronization
    When I deliberately link them again
    Then both computers can show the new link

  Scenario: Pinning a linked project makes the group active
    Given two linked projects are marked inactive
    When I pin one copy of the project
    Then the linked group is pinned
    And both computers show the group as active once the change syncs

  Scenario: An unrelated repository does not produce a link suggestion
    Given a paired computer has a project with the same name as mine
    And the two projects use different repositories
    When both projects are available in the workspace
    Then Clubhouse offers no same-repository suggestion for that pair
    And the projects remain separate
