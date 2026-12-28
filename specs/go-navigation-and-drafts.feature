Feature: Find and resume conversations in Clubhouse Go
  A paired computer owns each conversation. I can find it by context
  and return to my unfinished writing after switching away.

  Background:
    Given Studio and Travel are paired with Clubhouse Go
    And each computer has an agent named Reviewer in a project named Field Notes

  Scenario: Open the matching agent on the chosen computer
    Given the two Reviewers have different conversations
    When I search for Reviewer
    Then I see the two matches with their computer names
    When I open the Reviewer on Travel
    Then I see the Travel conversation

  Scenario: Find a project by name and return from its conversation
    Given the Field Notes projects are independent
    When I search for Field Notes
    Then I can distinguish the project matches by computer
    When I open Studio's Field Notes project and then its Reviewer
    And I go back from the conversation
    Then I return to Studio's Field Notes project

  Scenario: Reopen the same conversation from recent agents
    Given I opened the Reviewer on Travel
    And Go has been relaunched
    When I look at recent agents in Search
    Then I can reopen the Reviewer on Travel
    And I see the conversation for that computer

  Scenario: Recover separate drafts for same-named agents
    Given I typed "Check the studio notes" in the Studio conversation
    And I typed "Read the travel notes" in the Travel conversation
    When I relaunch Go and revisit both conversations
    Then Studio has the unfinished text "Check the studio notes"
    And Travel has the unfinished text "Read the travel notes"
    And neither draft has been sent

  Scenario: Keep a cleared draft empty after relaunch
    Given both Reviewers have saved unfinished text
    When I clear the unfinished text in the Studio conversation
    And I relaunch Go and revisit both conversations
    Then the Studio composer is empty
    And the Travel draft is still present

  Scenario: Refresh the open conversation after reconnect
    Given the Travel conversation is open and has an unsent draft
    And Travel disconnects after I have seen its latest message
    And a new reply arrives on Travel while it is disconnected from Go
    When Travel reconnects and conversation history catches up
    Then I see the new reply in the Travel conversation
    And the earlier message appears only once
    And my unsent draft is still available there
