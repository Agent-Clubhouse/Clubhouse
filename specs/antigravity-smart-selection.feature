Feature: Antigravity Smart routing pool selection
  Smart routing treats each Antigravity quota pool as an independent candidate.
  Default-model fallback, cooldowns, active helper load, and burn projections remain isolated per pool.

  Scenario: Smart routing chooses Gemini Models even when the default model mapping cannot be resolved
    Given Antigravity uses its default model preset and its default identity is not cached
    And Antigravity's live model list offers models for Gemini Models and Claude and GPT models
    And Claude and GPT models is exhausted while Gemini Models has 1% weekly usage
    When a new Auto helper is requested
    Then Smart routing prepares independent candidates for both groups
    And it selects a Gemini model in the Gemini Models group

  Scenario: Smart routing refuses cleanly when neither default identity nor a live model list can map any group
    Given Antigravity uses its default model preset and its default identity is not cached
    And no live model list is available for Antigravity
    And Antigravity reports separate Gemini Models and Claude and GPT models quota groups
    When a new Auto helper is requested
    Then Smart routing refuses instead of collapsing to worst-group quota
    And each Antigravity group records that no valid model mapping was available

  Scenario: A cooldown on Claude and GPT skips only that group during Smart routing
    Given Antigravity has healthy Gemini Models quota and a live model list for both groups
    And Claude and GPT models is in quota cooldown
    When a new Auto helper is requested
    Then Smart routing skips Claude and GPT models for cooling down
    And Gemini Models remains eligible and is chosen

  Scenario: Active and reserved helper load is tracked per Antigravity group
    Given Gemini Models, Claude and GPT models, and Codex each have 20% weekly usage
    And Claude and GPT models has four active helpers and two reserved helpers
    And Codex has one active helper while Gemini Models has none
    When a new Auto helper is requested
    Then Smart routing chooses Gemini Models for lower load
    And Gemini Models burn forecasting sees zero active helpers

  Scenario: A low-usage Gemini group with days left is not demoted by an awake orchestrator burst
    Given reset-aware routing is enabled with a 10% reserve
    And Gemini Models has 1% weekly usage with five days left and a brief active fixed burst
    And Codex has 55% weekly usage with five days left and no fixed burn
    When a new Auto helper is requested
    Then Smart routing chooses Gemini Models with positive steerable headroom
    And it does not demote Gemini Models as having no steerable headroom

  Scenario: A durable agent mapped to a Gemini model is not blocked by a capped sibling group
    Given a durable agent on Claude Code uses automatic failover with Antigravity configured to a Gemini model
    And Claude Code is exhausted
    And Antigravity's Claude and GPT models group is exhausted while Gemini Models has 5% weekly usage
    When the durable agent wakes for a fresh session
    Then automatic routing switches the agent to Antigravity's Gemini model
