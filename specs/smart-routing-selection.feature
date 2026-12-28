Feature: Smart routing selection
  Auto checks which providers can accept new helpers and explains its choice.
  A paired phone can show the host's reported quota and saved routing explanation.

  Scenario: Measured headroom comes before a temporarily unreadable provider
    Given Smart routing uses legacy selection without reset-aware reserves
    And Claude Code has used 20% of its weekly quota
    And the Codex quota read failed
    When a new Auto helper is requested
    Then it chooses Claude Code
    And the unreadable provider has no measured quota score

  Scenario: Temporarily unreadable quota can be used when measured quota is low
    Given Smart routing uses legacy selection without reset-aware reserves
    And Claude Code has used 85% of its weekly quota
    And the Codex quota read failed
    When a new Auto helper is requested
    Then it chooses Codex
    And the explanation identifies unknown quota as the fallback

  Scenario: A provider without a quota reader is used as a last resort
    Given Claude Code has used 85% of its weekly quota
    And Copilot is allowed as a last resort with no quota reading
    When a new Auto helper is requested
    Then it chooses Claude Code
    When Claude Code reaches its quota limit and another Auto helper is requested
    Then it chooses Copilot and explains that it is an unmeasured last resort

  Scenario: Reported exhaustion and the near-limit reserve both exclude candidates
    Given Smart routing uses legacy selection without reset-aware reserves
    And Claude Code is at 95% used with no reported limit reached
    And Codex reports that it has reached its limit
    When a new Auto helper is requested
    Then neither provider is chosen
    And the explanations distinguish the near-limit reserve from reported exhaustion

  Scenario: Distinct model groups keep their own weekly limits
    Given Antigravity reports that the Claude and GPT weekly group reached its limit
    And its Gemini weekly group reports 25% used
    When I review quota for that computer
    Then each group has its own weekly reading
    And the Claude and GPT limit does not make Gemini's reading exhausted

  Scenario: Fewer active helpers breaks a tie in measured quota
    Given Claude Code and Codex both have verified helper choices
    And both have used the same share of their weekly limits
    And Claude Code has two active helpers while Codex has one
    When another Auto helper is requested
    Then it chooses Codex
    And the routing explanation identifies lower load
    And the helper keeps the selected provider's difficulty mapping

  Scenario: A reported limit applies even when the usage percentage is low
    Given Claude Code reports that its weekly limit was reached at 50% used
    And Codex has weekly headroom
    When a new Auto helper is requested
    Then it chooses Codex and reports Claude Code's limit as reached

  Scenario: Each quota pool is balanced independently without a capped sibling blocking it
    Given a multi-pool provider reports separate weekly limits for Gemini Models and Claude and GPT models
    And Claude and GPT models reached its weekly limit while Gemini Models has used 5%
    When a new Auto helper is requested
    Then it chooses Gemini Models
    And the exhausted sibling pool does not exclude Gemini Models
