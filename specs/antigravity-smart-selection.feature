Feature: Antigravity Smart routing pool selection
  Smart routing evaluates each Antigravity quota pool as an independent candidate
  so healthy capacity in one model group is used even when another group is capped,
  cooling down, or heavily loaded.
  Unmapped default presets, per-group cooldowns, active and reserved helper counts,
  burn projections, and durable-agent wake failover stay isolated per pool.

  Scenario: Smart routing chooses Gemini Models even when the default model mapping cannot be resolved
    Given Antigravity uses its built-in default model preset
    And Antigravity's default model identity is not present in the local catalog cache
    And Antigravity's live model list offers valid models for Gemini Models and Claude and GPT models
    And Claude and GPT models is exhausted at 100% weekly usage while Gemini Models is at 1%
    When a new Auto helper is requested
    Then Smart routing prepares independent candidates for both Antigravity groups
    And it does not collapse Antigravity to an unscoped worst-group reading
    And it selects an explicit Gemini model in the Gemini Models group
    And it does not launch the ambiguous default model when its group is unknown

  Scenario: Smart routing falls back to Antigravity default when both groups are healthy without a live model list
    Given Antigravity uses its built-in default model preset
    And Antigravity's default model identity is not present in the local catalog cache
    And no fresh live model list is available for Antigravity
    And both Gemini Models and Claude and GPT models report healthy 20% weekly usage
    When a new Auto helper is requested
    Then Smart routing falls back to a single healthy Antigravity default candidate
    And it does not refuse the request with missing model mappings

  Scenario: Smart routing preserves an explicit unmapped custom preset model instead of replacing it
    Given Antigravity uses an explicit custom preset model that does not map to any reported group
    And Antigravity's live model list offers other models for Gemini Models and Claude and GPT models
    And both Gemini Models and Claude and GPT models report healthy weekly usage
    When a new Auto helper is requested
    Then Smart routing keeps the user's explicit custom preset model as a single candidate
    And it does not silently replace the custom model with per-group models from the live list

  Scenario: A cooldown on Claude and GPT skips only that group during Smart routing
    Given Antigravity has healthy readings for both Gemini Models and Claude and GPT models
    And Antigravity's live model list offers valid models for both groups
    And Claude and GPT models is in quota cooldown after a session rate-limit error
    When a new Auto helper is requested
    Then Smart routing skips Claude and GPT models for cooling down
    And Gemini Models remains eligible without a provider-wide cooldown block
    And Smart routing selects Gemini Models with an explicit Gemini model
    And Antigravity is not marked skipped as a provider while Gemini Models runs

  Scenario: Active and reserved helper load is tracked per Antigravity group
    Given Gemini Models, Claude and GPT models, and Codex each report 20% weekly usage
    And Claude and GPT models has four active helpers and two reserved helper starts
    And Codex has one active helper while Gemini Models has no active or reserved helpers
    When a new Auto helper is requested
    Then Smart routing compares load separately for each Antigravity group
    And busy work on Claude and GPT models does not inflate Gemini Models load
    And it chooses Gemini Models over Codex and Claude and GPT models for lower load
    And burn forecasting for Gemini Models sees zero active helpers

  Scenario: Running Antigravity sessions with an unknown model are counted conservatively in every group
    Given Antigravity has current readings for Gemini Models and Claude and GPT models
    And one running helper is known to use Gemini Models while another is known to use Claude and GPT models
    And an additional running helper and a running fixed agent have no identifiable active model
    When Clubhouse counts active sessions for each Antigravity group
    Then each known-model helper is counted only in its own group
    And the unknown-model helper and fixed agent are counted conservatively in every group so neither load nor burn reads as idle

  Scenario: A low-usage Gemini group with days left is not demoted by an awake orchestrator burst
    Given reset-aware routing is enabled with a 10% reserve for every provider
    And Gemini Models reports 1% weekly usage with five days left until reset
    And Gemini Models has one active fixed agent with a brief measured fixed burst rate
    And Codex reports 55% weekly usage with five days left and no fixed burn
    When a new Auto helper is requested
    Then Smart routing keeps positive steerable headroom on Gemini Models
    And it does not demote Gemini Models as having no steerable headroom
    And it chooses Gemini Models over the more heavily used provider

  Scenario: A durable agent mapped to a Gemini model is not blocked by a capped sibling group
    Given a durable agent on Claude Code enables automatic wake routing to Antigravity
    And Antigravity's configured durable preset resolves to a Gemini model
    And Claude Code reports that its weekly limit is exhausted
    And Antigravity's Claude and GPT models group is exhausted while Gemini Models reports 5% weekly usage
    When the durable agent wakes for a fresh session
    Then automatic routing scopes Antigravity quota and cooldown checks to the Gemini model's group
    And exhaustion in Claude and GPT models does not disqualify Antigravity
    And it switches the durable agent to Antigravity's Gemini model

  Scenario: A durable agent running on an exhausted Antigravity group switches to its healthy sibling group first
    Given a durable agent is currently running a Claude model on Antigravity with automatic routing enabled
    And Antigravity's configured durable preset resolves to a healthy Gemini model
    And Antigravity's Claude and GPT models group is exhausted while Gemini Models reports 5% weekly usage
    And Codex reports healthy weekly quota
    When automatic routing evaluates the durable agent
    Then it checks Antigravity quota and cooldown against the agent's running Claude model rather than staying on the exhausted group
    And it switches the durable agent to Antigravity's healthy Gemini model before leaving Antigravity for Codex

  Scenario: A durable agent running on a healthy Antigravity group stays even when the preset targets an exhausted group
    Given a durable agent is currently running a Gemini model on Antigravity with automatic routing enabled
    And Antigravity's configured durable preset resolves to a Claude model whose group is exhausted and cooling down
    And Antigravity's Gemini Models group reports 5% weekly usage with no cooldown
    And Codex reports healthy weekly quota
    When automatic routing evaluates the durable agent
    Then it checks Antigravity quota and cooldown against the agent's running Gemini model rather than the Claude preset
    And it keeps the durable agent on Antigravity because its running group is healthy
