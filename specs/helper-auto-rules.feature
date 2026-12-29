Feature: Helper Auto rules
  Desktop operators can schedule provider preferences for new Auto helpers.
  Clubhouse Go shows the paired computer's presets and whether Auto is enabled.

  Scenario: A rule starts and expires at the scheduled instants
    Given a rule is saved on Desktop to prefer Claude Code from 09:00 until 10:00 UTC
    When I review it just before 09:00 UTC
    Then the rule is scheduled
    When I review it at 09:00 UTC
    Then the rule is active
    When I review it at 10:00 UTC
    Then the rule has expired

  Scenario: Higher priority takes precedence over a shorter active rule
    Given a broad Codex rule overlaps a shorter Claude Code rule
    And the Codex rule has higher priority
    When an Auto request can use either provider during the overlap
    Then it chooses Codex
    And the routing explanation identifies the broad rule

  Scenario: A shorter rule wins when overlapping rules have equal priority
    Given a broad Codex rule overlaps a shorter Claude Code rule at the same priority
    And both providers can accept a new Auto helper
    When a helper is requested during the overlap
    Then it chooses Claude Code
    And the routing explanation identifies the shorter rule

  Scenario: An active fallback rule applies when the first provider is capped
    Given a short Claude Code rule comes before an overlapping Codex rule
    And Claude Code has reached its quota limit
    And Codex can accept new work
    When an Auto helper is requested during the overlap
    Then it chooses Codex
    And the routing explanation identifies the Codex rule that applied

  Scenario: A project can turn off Auto even when the computer allows it
    Given Auto routing is enabled on the computer
    And a project turns Auto off
    When I check routing for that scope
    Then Auto is off because the project turned it off
    And the computer's Auto setting remains enabled

  Scenario: Ordinary Auto selection resumes after the last rule expires
    Given a Claude Code preference ends at 10:00 UTC
    And Codex would win the ordinary quota comparison
    And there is no other active rule
    When an Auto helper is requested at 10:00 UTC
    Then it chooses Codex
    And the decision shows no applied rule
    And the expired preference can still be reviewed on Desktop

  Scenario: Deleting the last rule after approval keeps remaining expired rules valid across restart
    Given two expired rules and one active Codex rule are saved on Desktop
    And deleting the active rule waits for app settings approval
    When I approve deleting the last rule
    Then the active rule is removed and the settings revision advances
    And the two expired rules remain intact and readable after restart

  Scenario: Deleting a rule with an outdated revision is refused without changing saved rules
    Given two expired rules and one active Codex rule are saved on Desktop
    When a rule deletion is approved using an outdated settings revision
    Then the deletion is refused as out of date
    And the saved rules and settings revision remain unchanged
