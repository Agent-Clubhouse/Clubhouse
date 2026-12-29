Feature: Durable agent automatic failover
  An opted-in durable chat agent can switch away from a capped or cooling model group
  at a verified safe point without overwriting saved provider settings or losing queued work.
  When the current provider offers a healthy sibling model group, automatic failover
  prefers that sibling group before moving to another provider.

  Scenario: Automatic failover defers during pending approvals or active turns and refuses terminal runtimes
    Given a durable agent enables automatic routing in chat mode
    And a terminal agent also enables automatic routing
    When the current provider reaches its plan limit while a permission approval is waiting
    Then automatic failover refuses to switch the terminal agent
    And it defers switching the chat agent without cancelling or answering the approval
    And it still defers while a turn is active without a quota stall
    When the approval settles and the turn ends cleanly
    Then automatic failover switches the chat agent at the turn boundary

  Scenario: Queued messages are preserved across automatic failover and cleared only after startup succeeds
    Given an opted-in durable chat agent has queued user messages waiting to run
    When the current provider stalls on its plan limit at a safe point
    Then Clubhouse saves the queued messages before stopping the current session
    And it starts the replacement session fresh with a bounded continuity summary and the queued messages
    And it clears the preserved messages only after the replacement session starts
    And the agent's saved provider and model preferences remain unchanged

  Scenario: Failed replacement startup keeps the pending handoff, queued messages, and warning notice intact
    Given an opted-in durable chat agent has queued user messages waiting to run
    And starting the replacement session will fail after the current session stops
    When automatic failover runs at a quota stall
    Then the pending handoff stays marked unfinished for the next wake
    And the preserved queued messages remain saved on disk
    And a warning notice explains that queued work and session context will be delivered on the next wake
    And the agent's saved provider settings remain unchanged

  Scenario: A durable agent on an exhausted Antigravity group switches to a healthy Antigravity group first
    Given an opted-in durable chat agent is running a Claude model on Antigravity
    And Antigravity's live model catalog lists a valid model for Gemini Models
    And Claude and GPT models is exhausted at 100% weekly usage while Gemini Models is at 5%
    And Codex also reports healthy weekly quota
    When automatic failover evaluates the durable agent at a quota stall
    Then it switches the agent within Antigravity to the healthy Gemini Models group first
    And the replacement session starts fresh on the Gemini model with continuity bootstrap
    And the switch notice reports the change within Antigravity without altering saved settings

  Scenario: A durable agent switches to a fallback provider when no healthy sibling group is available
    Given an opted-in durable chat agent is running a Claude model on Antigravity
    And Antigravity's Claude and GPT models group is exhausted at 100% weekly usage
    And Antigravity's Gemini Models group is also exhausted at 100% weekly usage
    And Codex reports healthy weekly quota
    When automatic failover evaluates the durable agent at a quota stall
    Then automatic routing finds no healthy sibling group on Antigravity
    And it fails over cleanly to Codex instead

  Scenario: Cooling-down sibling groups are skipped and non-emergency switches respect the switch cooldown
    Given an opted-in durable chat agent is running a Claude model on Antigravity
    And Claude and GPT models is exhausted while Gemini Models is in rate-limit cooldown
    And Codex reports healthy weekly quota
    When automatic routing evaluates the durable agent
    Then it skips the cooling-down Gemini Models group and switches to Codex
    And after a switch completes, a non-emergency low-headroom check within the switch cooldown window holds on the current provider
