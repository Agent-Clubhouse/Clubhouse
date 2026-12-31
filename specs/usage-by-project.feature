Feature: Usage by project
  As a person running agents in several projects
  I want ranked token usage for each project, with the roles behind it
  So that I can understand unexpected use and decide where work goes

  These scenarios cover the usage summary. No page shows project rows yet.

  Scenario: Projects are ranked by reported tokens and reconcile to the total
    Given a project whose lead and helper each finished a turn on Claude
    And the Dispatcher finished a turn of its own
    And a turn was recorded with no project
    And another project's Codex turn reported output but no input
    And the lead's turn is in both the usage store and the log
    And the log also holds the lead's lifetime session total
    When I inspect usage by project for that day
    Then each project, the Dispatcher and Unattributed has its own row, largest first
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
    And the helper turn is Unattributed rather than guessed from its parent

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
    And the summary says the totals are a lower bound
    And a period with no recorded turns has no project rows

  Scenario: Project usage stays on this computer
    Given a paired computer asks this one for its usage summary
    When this computer answers
    Then the answer has no project names, project identifiers or project rows
