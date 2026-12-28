Feature: Quota Actions
  A quota Action watches a selected provider bucket and can adjust future
  helper routing or request an explicitly authorized provider handoff.

  Scenario: Only a fresh reading in the selected weekly bucket triggers the Action
    Given an enabled notification Action watches 90% usage in Antigravity's Gemini weekly bucket
    And desktop notifications and the "An agent asks for me" preference are enabled
    When the Claude and GPT weekly bucket reaches 100%
    Then the Action does not run
    When the Gemini weekly bucket is reported above 90% using a stale reading
    Then the Action does not run
    When a fresh Gemini weekly reading above 90% arrives after that reading's window has reset
    Then the Action does not run
    When a fresh Gemini weekly reading reaches 90% in the current window
    Then the Action sends one notification
    And the run history identifies the selected quota bucket

  Scenario: Re-arming and cooldown prevent repeated runs around the threshold
    Given an Action fires at 90% usage, re-arms at 80%, and has a one-hour cooldown
    And it has already fired in the current quota window
    When Clubhouse restarts and fresh readings move from 89% to 91% after the cooldown
    Then the Action does not run again
    When fresh readings move from 80% to 91% in that window
    Then the Action runs again
    When a fresh reading in a new reset window is already above 90% during the new cooldown
    Then the Action does not run again yet
    When another above-threshold reading arrives in the new window after the cooldown
    Then the Action runs again without needing a reading at or below 80%

  Scenario: A quota Action expires active and scheduled Helper Auto rules
    Given Helper Auto has an active rule and a future rule for one provider
    And another provider has its own active rule
    And an authorized Action is configured to expire rules for the first provider
    When the Action's selected quota threshold is met
    Then the active rule for the first provider ends immediately
    And the future rule for that provider is removed
    And the other provider's rule remains active
    And the run history reports two affected rules

  Scenario: A failover step requires explicit consent to a lossy summary handoff
    Given I am configuring a quota Action to move a durable chat agent to a fallback provider
    And I have left the lossy summary handoff option at its default
    When I try to save the Action
    Then Clubhouse refuses to save the failover step and asks for explicit opt-in
    And the agent stays on its current provider and conversation
    And no handoff is created

  Scenario: A safe failover carries queued work into a new conversation and resists switching back
    Given an authorized quota Action explicitly opts into a lossy summary handoff
    And a running durable chat agent is idle with one short queued message and no pending decision or tool call
    And its latest transcript entry is short enough to fit in the handoff excerpt and contains a recognizable credential
    And an available fallback can preserve Access and execution policy and has enough quota headroom
    When the selected quota condition triggers the failover
    Then the agent restarts on the fallback in a fresh conversation
    And a visible notice identifies the move as a lossy summary handoff
    And the fallback agent receives the queued message and a bounded handoff with the credential redacted
    When another Action attempts failover for that agent during its failover cooldown
    Then the run reports the cooldown and the agent stays on the fallback
    When the cooldown ends but the old provider is still inside the recent-provider exclusion period
    And another Action attempts failover with the old provider as its only fallback
    Then the run reports that the old provider was recently switched away from

  Scenario: Failover refuses to interrupt active work while the current model still has quota
    Given an authorized quota Action explicitly opts into a lossy summary handoff
    And its running target is in the middle of a turn with quota left for its current model
    When the Action runs because its configured quota threshold is met
    Then the run reports that the target is in the middle of a turn
    And the current conversation continues on its provider with its queue intact

  Scenario: Failover skips incompatible and low-headroom providers
    Given an authorized quota Action explicitly opts into a lossy summary handoff for an idle chat agent
    And the first fallback cannot preserve the agent's Access level
    And the only other fallback has measured headroom below the configured minimum
    When the Action runs because its configured quota threshold is met
    Then the run reports why each fallback was skipped
    And the agent stays on its current provider

  Scenario: A dry run reports its plan without spending the trigger or changing state
    Given an enabled quota Action would fire on the current fresh reading
    And it would expire an active Helper Auto rule and move a running chat agent that is idle
    And lossy handoff is explicitly enabled and an otherwise eligible fallback has unknown quota
    When I preview the Action
    Then the preview says the quota trigger would fire and identifies the rule that would expire
    And it shows the proposed provider and restart with headroom marked unverified
    But the rule, provider, conversation, and queued work stay as they were
    And no Action run, handoff notice, or settings audit entry is added
    When the same qualifying quota reading is next evaluated for real
    Then the Action can still run
