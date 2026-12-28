Feature: Usage attribution and diagnostics
  Usage summarizes activity on the selected computer. Diagnostics let
  a person inspect or share a record of app behavior separately.

  Scenario: A repeated turn contributes to usage only once
    Given the same finished helper turn was recorded in the usage store and the local log
    And the log also holds a running session total that includes that turn
    When I inspect the computer's usage for the UTC day of the turn
    Then the helper row counts one turn
    And its token figures include the finished turn once

  Scenario: An unreported token figure stays unknown
    Given one finished turn reported zero output tokens
    And another finished turn omitted output tokens
    And neither reported reasoning tokens
    When I inspect usage for their period
    Then the reported output total is zero
    And the summary counts one turn with no reported output
    And reasoning usage is unknown

  Scenario: A failed plan limit refresh can retain the last reading
    Given the selected computer has a prior reading for a provider's plan limit
    When a refresh fails to obtain that limit
    Then the last reading remains available with its original age
    And the usage totals describe the newly selected period
    When a later refresh reports that the provider has no applicable plan limit
    Then the prior reading is no longer shown as the current limit

  Scenario: A period with no recorded turns shows no usage
    Given no finished turns were recorded on the selected computer in the chosen UTC period
    When I inspect usage for that period
    Then the usage view says no usage was logged
    And the empty period does not imply all token counts were zero
    And a separately available plan limit can still be shown

  Scenario: A diagnostics export limits the data it shares
    Given I have recorded diagnostics for a recent app problem
    And the app handled private content while the problem occurred
    When I prepare a diagnostics export
    Then the export can describe timing and the kind of operation
    And it excludes private conversation text and credentials
    And generating an export does not by itself enable continuous telemetry export

  Scenario: Usage follows the selected computer
    Given two paired computers have each recorded finished turns
    When I inspect usage on the first computer
    Then the period shows the first computer's recorded turns
    When I switch to the second computer and inspect the same period
    Then the period shows the second computer's recorded turns
    And it does not combine the two computers' totals
    And the selected period is still measured in UTC
