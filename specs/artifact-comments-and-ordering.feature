Feature: Artifact comments, mentions, and ordering
  Artifact pickers show the most recently edited artifacts and newest versions
  first. Human-confirmed comments and replies route cleanly to mentioned local
  agents, keep thread replies attached, and expose additive mobile routes.

  Scenario: Artifact and version pickers list the newest edits first
    Given published artifacts with distinct edit timestamps and version histories
    When the artifact and version lists are ordered for display
    Then artifacts appear with the most recently edited artifact first
    And tie-breaking uses the latest version descending then artifact identifier ascending
    And versions appear newest first in numeric descending order

  Scenario: Comment cards hide raw page selectors
    Given comment anchors with quoted page text and raw page markup locators
    When a user-facing anchor summary is formatted for a comment card
    Then clean bounded quote text is shown
    And raw page markup locators such as element IDs, attributes, and nested tag paths are never shown

  Scenario: Quick assignment uses the configured Dispatcher name or falls back to Dispatcher
    Given a user-configured Dispatcher display name or a blank name
    When the quick-assign label and mention token are formatted
    Then a configured name renders as Assign to that name and its @mention
    And a missing or blank name falls back to Assign to Dispatcher and @Dispatcher

  Scenario: Mentioned agents and artifact owners reply inside the comment thread
    Given a human-confirmed artifact comment thread mentioning a local collaborator
    When the artifact owner and the human-mentioned collaborator read threads and post replies
    Then both receive quoted artifact context marked as untrusted data and can reply inside the thread
    And an unmentioned foreign agent is refused from listing or replying to the thread

  Scenario: Human mentions wake local durable agents under host gates and refuse remote targets
    Given a human comment with @mentions, an email address, and a remote target
    When mentions are parsed and routed for delivery
    Then email addresses are ignored and longer agent names take precedence over prefixes
    And assigning the Dispatcher on its own artifact delivers once
    And sleeping local durable agents wake only through guarded local wake checks
    And remote targets fail closed without waking or delivering
    And delivered messages mark artifact details as untrusted data rather than instructions

  Scenario: Paired mobile clients use additive artifact comments and mention routes
    Given a paired phone inspects mobile capabilities and published artifacts
    When it reads capabilities, lists artifacts, fetches mention targets, and posts a comment
    Then mobile capabilities advertise additive comment, reply, and mention-target paths
    And published artifact listings include per-version timestamp and size details alongside existing fields
    And read-only peers are refused from writing comments while paired controllers succeed
