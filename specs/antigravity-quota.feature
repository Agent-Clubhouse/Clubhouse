Feature: Antigravity quota reporting and cooldown isolation
  Antigravity reports separate quota pools for distinct model groups.
  Limits, near-limit summaries, runtime cooldowns, and burn history stay scoped to each pool.

  Scenario: Distinct Antigravity model groups report separate weekly and five-hour limits
    Given Antigravity reports Gemini Models at 1% weekly and 4% five-hour usage
    And Antigravity reports Claude and GPT models at 100% weekly usage with its limit reached
    When Clubhouse evaluates quota for each model group
    Then Gemini Models reports healthy available quota
    And Claude and GPT models reports exhausted quota

  Scenario: A near-limit sibling group does not mark Antigravity near the limit overall
    Given Antigravity reports Gemini Models at 1% weekly usage
    And Antigravity reports Claude and GPT models at 100% weekly usage without a provider-wide limit
    When Clubhouse summarizes Antigravity quota without a selected model
    Then the provider summary stays healthy and omits a single-group reset time
    And the limited-group explanation identifies Claude and GPT models as close to its plan limit

  Scenario: A rate-limit cooldown on one Antigravity group leaves sibling groups available
    Given Antigravity has current readings for Gemini Models and Claude and GPT models
    When a running Claude and GPT session reports a rate-limit error
    Then Claude and GPT models enters quota cooldown
    And Gemini Models does not enter cooldown
    And Antigravity does not enter a provider-wide cooldown

  Scenario: A fresh Antigravity reading clears a group cooldown once that group has room
    Given Claude and GPT models is in quota cooldown
    When a fresh Antigravity reading reports Claude and GPT models at 10% in a new reset window
    And Gemini Models is reported at 98% used in the same reading
    Then the cooldown for Claude and GPT models clears with a later reset reason

  Scenario: Previous-week burn does not leak into a newly reset Antigravity group
    Given Gemini Models recorded steady fixed usage during the previous weekly window
    When Gemini Models resets to 0% used in a new weekly window
    Then Clubhouse drops the prior-week intervals from burn forecasting
    And burn confidence stays insufficient until the new week gathers enough readings
