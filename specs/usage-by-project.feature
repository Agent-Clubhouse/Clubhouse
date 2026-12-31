Feature: Usage by project
  As a person running agents in several projects
  I want ranked token usage for each project, with the roles behind it
  So that I can understand unexpected use and decide where work goes

  Scenario: Projects are ranked by reported tokens and reconcile to the total
    Given a project whose lead and helper each finished a turn on Claude
    And the Dispatcher finished a turn of its own
    And a turn was recorded with no project
    And another project's Codex turn reported output but no input
    And the lead's turn is in both the usage store and the log
    And the log also holds the lead's lifetime session total
    When I inspect usage by project for that day
    Then each project, the Dispatcher and Unknown project has its own row, largest first
    And a project's roles add up to its row
    And the rows add up to the total for every figure, missing count and turn count
    And cached input, reasoning, the repeated turn and the session total are not added again
    And the project with unreported input is marked as a lower bound

  Scenario: A provider filter uses the same turns and its own denominator
    Given the same recorded turns
    When I inspect usage by project for one provider
    Then the rows add up to that provider's total
    And shares are of that provider's reported tokens
    And the providers together add up to the total for all providers

  Scenario: Usage stays with the project recorded for the turn
    Given turns recorded for projects that were later renamed or removed
    And two projects that now share a display name
    And a helper turn that names its parent but no project
    When I inspect usage by project
    Then every recorded project keeps its own row and figures
    And a removed project is labeled as unavailable with its own identifier
    And projects that share a name can be told apart
    And the helper turn is under Unknown project rather than guessed from its parent

  Scenario: Unknown use is not shown as zero
    Given a project whose turns reported no usage
    And another project that reported zero tokens
    When I inspect usage by project
    Then the first project's tokens are unknown and it has no share
    And the second project's tokens are zero
    And no percentage is shown when no tokens were reported at all

  Scenario: Missing history is not presented as complete
    Given usage recording is off or a recorded line is damaged
    When I inspect usage by project
    Then readable turns are still counted
    And the page says the totals are a lower bound
    And a period with no recorded turns shows no project rows

  Scenario: Project usage stays on this computer
    Given a paired computer asks this one for its usage summary
    When this computer answers
    Then the answer has no project names, project identifiers or project rows

  Scenario: A row's bar and percentage are its share of the total
    Given usage by project is shown
    Then the filled part of each row's bar is as long as its percentage
    And the bar is split into new input, reused input and output, named in a legend
    And a project whose tokens are unknown has no bar and no percentage

  Scenario: Role details work from the keyboard and without color
    Given usage by project is shown
    When I move to a project's row with the keyboard and expand it
    Then a table gives each role's tokens, new input, reused input, output and turns
    And the row says whether it is expanded
    When I collapse it
    Then its roles are hidden again

  Scenario: A row says who used most of it only when that is known
    Given a project where one role used more than half of the tokens
    When every turn in it reported its input and output
    Then the row names that role and its share
    But a project with one role, no majority or unreported figures has no such line

  Scenario: A turned-off provider is left out and named
    Given a provider with recorded turns in the period has been turned off
    When I inspect usage by project
    Then its turns are not in the rows or the total, as in Tokens used
    And a note says the provider is turned off and its usage isn't included
    But a turned-off provider with no turns in the period isn't mentioned

  Scenario: A late answer for an earlier period is not shown
    Given I have asked for the last 7 days while today's usage is still being read
    When today's answer arrives after the 7 day answer
    Then the project rows still show the last 7 days
