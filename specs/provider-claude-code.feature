Feature: Claude Code provider behavior
  Claude Code supports all five Access levels in chat and terminal, accepts
  model family aliases, uses hook-backed approvals by default, and reports
  weekly and five-hour plan usage for reserves and Smart routing.

  Scenario: All five Access levels work while independent policy overrides are refused
    Given a Claude Code agent is configured for chat or the terminal
    When I check the available Access levels for each runtime
    Then Plan, Ask first, Auto-accept edits, Auto, and Full access are all available
    When a launch requests an independent Codex-style sandbox or approval policy for Claude Code
    Then Clubhouse refuses the override for chat, terminal, and headless runs
    And states that Claude Code's native permissions remain unchanged

  Scenario: Model family aliases and long-context suffixes are accepted without catalog entries
    Given Claude Code reports a live model list with explicit model entries
    When I validate a known family alias or its long-context variant against that list
    Then Clubhouse accepts the alias even when the list does not include it
    When I validate an unknown model name or an empty long-context suffix
    Then Clubhouse rejects it
    When I validate an effort level for a family alias with no unique catalog entry
    Then Clubhouse refuses to borrow another model's effort levels

  Scenario: Unattended Full access denies Claude Code safety checks up to the retry limit
    Given an unattended helper runs Claude Code at Full access
    When Claude Code raises its own safety check, such as a wide removal check
    Then Clubhouse denies the request automatically with the provider's reason
    And leaves no pending approval prompt waiting for a person
    When a request comes from a user rule, hook, organization policy, compound command, or user question
    Then Clubhouse still waits for a person to answer
    When the same safety check is denied three times in a row and raised a fourth time
    Then the fourth request waits for a person

  Scenario: Hook approvals default on with session history and preapproved Dispatcher tools
    Given a Claude Code installation with default settings
    When I inspect Claude Code's built-in provider capabilities
    Then hook-backed approvals are enabled by default
    And session history reading and resume are supported
    And Clubhouse's own Dispatcher tools can be preapproved without bypassing grants
    And reported skill inventories are accepted only from Claude's session initialization report

  Scenario: Weekly, five-hour, and model-scoped usage windows stay separate from quota pools
    Given Claude Code returns five-hour, weekly, and model-scoped usage windows
    When Desktop reads the usage snapshot
    Then each window keeps its own usage percentage and reset time
    And named weekly model windows stay tied to their matching model rather than acting as pools
    When Claude Code reports that plan rate limits do not apply to the current login
    Then Desktop records usage as not applicable rather than as a failed read
    When Claude Code returns an unrecognized usage payload
    Then Desktop rejects the snapshot instead of inventing usage numbers

  Scenario: Reset-aware Smart routing enforces Claude Code reserves across both windows
    Given reset-aware Smart routing keeps a 20% reserve for Claude Code
    When Claude Code reports 30% weekly usage and 80% five-hour usage on a fresh reading
    Then Auto holds Claude Code back at its configured reserve and names the five-hour window
    When Claude Code's quota reading is missing or stale under the reserve policy
    Then Auto holds Claude Code back as having incomplete quota
