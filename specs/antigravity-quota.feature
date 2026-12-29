Feature: Antigravity quota reporting and cooldown isolation
  Antigravity reports independent plan limits for separate model groups such as
  Gemini Models and Claude and GPT models.
  Each group keeps its own usage state, near-limit summary, runtime rate-limit
  cooldown, and same-epoch burn history so pressure in one group never hides
  available capacity in another.

  Scenario: Distinct Antigravity model groups report separate weekly and five-hour limits
    Given Antigravity reports a fresh reading with two distinct model groups
    And Gemini Models reports 1% weekly usage and 4% five-hour usage with future resets
    And Claude and GPT models reports 100% weekly usage with its limit reached
    When Clubhouse evaluates quota for each Antigravity model group
    Then Gemini Models reports healthy available quota
    And Gemini Models keeps its own 1% weekly and 4% five-hour readings
    And Claude and GPT models reports exhausted quota at 100% weekly usage
    And exhaustion in Claude and GPT models does not mark Gemini Models exhausted
    And asking specifically about Gemini Models still reports healthy quota

  Scenario: A near-limit sibling group does not mark Antigravity near the limit overall
    Given Antigravity reports a fresh reading with two distinct model groups
    And Gemini Models reports 1% weekly usage with a future reset
    And Claude and GPT models reports 100% weekly usage without a provider-wide limit reached
    When Clubhouse summarizes Antigravity quota without a selected model
    Then the provider summary reports healthy available quota rather than near the limit
    And the provider summary omits any single group's reset time and limiting window
    And the limited-group list names only Claude and GPT models
    And the limited-group explanation identifies Claude and GPT models as close to its plan limit
    And an explicit start targeting a Gemini model receives no false near-limit warning
    And an explicit start targeting a Claude model warns that Claude and GPT models is close to its limit

  Scenario: A rate-limit cooldown on one Antigravity group leaves sibling groups available
    Given Antigravity has current readings for Gemini Models and Claude and GPT models
    And Gemini Models has 1% weekly usage while Claude and GPT models is at its limit
    When a running Antigravity session using a Claude model reports a rate-limit error
    Then Claude and GPT models enters quota cooldown for future automatic routing
    And checks scoped to Claude and GPT models or a Claude model report an active cooldown
    And Gemini Models does not enter cooldown when checked by group or by a Gemini model
    And Antigravity as a whole does not enter a provider-wide cooldown
    And other healthy groups on Antigravity remain immediately usable
    And a login or availability failure would still cool down the whole provider

  Scenario: A fresh Antigravity reading clears a group cooldown once that group has room
    Given Antigravity has current readings for Gemini Models and Claude and GPT models
    And Claude and GPT models entered quota cooldown after a session rate-limit error
    When a fresh Antigravity reading arrives after the cooldown began
    And the fresh reading reports Claude and GPT models at 10% usage in a later reset window
    And the same reading reports Gemini Models at 98% usage
    Then Clubhouse evaluates the Claude and GPT models cooldown against its own group reading
    And high usage in Gemini Models does not prevent Claude and GPT models from recovering
    And the cooldown for Claude and GPT models clears with a later reset reason
    And Claude and GPT models is no longer reported as cooling down

  Scenario: Previous-week burn does not leak into a newly reset Antigravity group
    Given Gemini Models recorded steady fixed usage during the previous weekly reset window
    And those prior-week readings occurred within the last few hours before the reset
    When Gemini Models resets to 0% weekly usage in a new weekly reset window
    And an active fixed agent is still running on Gemini Models
    Then Clubhouse drops every prior-week interval from burn forecasting for Gemini Models
    And burn confidence stays insufficient with no projected fixed or total burn rate
    And stale prior-week usage cannot inflate projected burn in the fresh week
    And Gemini Models keeps its full weekly headroom until new-week readings accumulate
    And Smart routing does not demote Gemini Models on phantom prior-week burn

  Scenario: An unscoped provider failover check treats a single-group cooldown as cooling down
    Given Antigravity has current readings for Gemini Models and Claude and GPT models
    And Claude and GPT models enters quota cooldown after a session rate-limit error
    When Clubhouse checks Antigravity conservatively across all model groups for provider failover
    Then the provider-wide check without group aggregation remains clear so Gemini Models stays usable
    And the conservative all-groups check reports Antigravity as cooling down
    And once a fresh reading clears the Claude and GPT models cooldown the all-groups check reports available
