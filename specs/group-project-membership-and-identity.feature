Feature: Group project membership and identity
  Group membership distinguishes members by the computer they belong to.
  A phone's network pairing and a group's member roles have separate authority.

  Scenario: A computer-qualified mention selects one of two same-named members
    Given Alex on Desk and Alex on Studio are both group members
    And both agents use the same local identifier on their own computers
    When I mention Alex by name alone in a board post
    Then both members are identified as recipients of the mention
    And I am told to qualify the name
    When I mention Alex with Studio's name
    Then the mention identifies only Alex on Studio
    And the two members remain separately addressable

  Scenario: Phone network membership requires a persistent pairing
    Given a computer is accepting pairings and its Annex Network is on
    When I pair my phone for this session only
    Then I can use that one-to-one pairing while it lasts
    And the phone does not become an Annex Network member
    When I make a persistent pairing and the computer accepts my request to join the network
    Then the phone sees that its network membership was confirmed
    And it can connect to other member computers without pairing with each one again

  Scenario: A group role change is decided by the native owner
    Given I am using my phone as the human on a paired computer
    And that computer owns a group project with an eligible local member
    When I submit a role change from the current roles view
    Then the acknowledgement confirms submission
    When the host confirms the change and I refresh the roles view
    Then the new role setting is visible
    When I try the same change through a computer that only has a copy of the group
    Then that computer refuses it and the owning computer's role setting stays as saved

  Scenario: A change to the roster leaves an old role view out of date
    Given I opened the owning computer's role view for a group
    And one of its members is eligible for a new role
    When I submit a role change and the member leaves before the host commits it
    Then the host refuses to grant the role from that view
    And the member gains no permission through the group
    When I read the roles again on the owning computer
    Then the departed agent is no longer eligible for a new member role

  Scenario: A phone creates a group on its selected computer
    Given my paired computer offers group creation
    And it has a registered project I can choose as the group's scope
    When I submit a group name and select that scope
    Then the computer acknowledges the request
    And the acknowledgement alone does not confirm creation
    When I read the completed outcome for that request
    Then it names the new group and its scope on that computer
    And reading the outcome again does not create another group
