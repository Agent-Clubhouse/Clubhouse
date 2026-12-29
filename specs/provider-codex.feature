Feature: Codex provider behavior
  Codex separates sandbox and approval policies, restricts terminal and headless
  choices to what each runtime can enforce, protects helper ceilings, and reports
  structured rate-limit windows by duration.

  Scenario: Chat exposes all five Access levels while the terminal omits Plan and Auto-accept edits
    Given a Codex agent is being configured
    When I check the available Access levels for chat and the terminal
    Then chat offers Plan, Ask first, Auto-accept edits, Auto, and Full access
    And the terminal offers only Ask first, Auto, and Full access
    When a saved Plan or Auto-accept edits agent starts in the terminal
    Then it starts at Ask first instead

  Scenario: Independent sandbox and approval overrides apply without clearing the other axis
    Given a Codex chat agent is set to Auto or Full access
    When I apply an explicit Read only sandbox while leaving approval policy unset
    Then the sandbox becomes Read only while the approval policy stays Never ask
    When I apply an explicit Ask when needed approval policy while leaving sandbox unset
    Then the approval policy becomes Ask when needed while the explicit default sandbox stays intact
    When a Codex terminal agent has neither axis set outside free-agent mode
    Then both axes remain owned by the Codex installation rather than inferred by Clubhouse

  Scenario: Never ask preserves explicit sandboxes without promising approval prompts
    Given a Codex agent runs with a Read only sandbox and Never ask approval policy
    When the agent starts in chat, the terminal, or headless mode
    Then Clubhouse keeps both the Read only sandbox and Never ask policy unchanged
    And never treats Auto or Full access as permission to remove the explicit sandbox
    When a headless Codex run requests Ask when needed or Ask for untrusted commands
    Then Clubhouse refuses because headless mode cannot display approval requests

  Scenario: Terminal, headless, and version checks enforce verified execution policy limits
    Given a Codex agent specifies an independent execution policy
    When it tries to run Ask for untrusted commands in the terminal
    Then Clubhouse refuses and notes that untrusted-command approval requires chat
    When a headless Codex resume tries to apply an independent sandbox or approval policy
    Then Clubhouse refuses because headless resume cannot apply independent policy flags
    When the installed Codex version is older than the supported policy schema floor
    Then Clubhouse does not launch chat with independent policy overrides

  Scenario: Helper launches inherit parent execution boundaries and reject escalation
    Given a parent Codex agent runs with a Workspace write sandbox and Ask when needed approval
    When a helper requests no overrides under that parent
    Then the helper inherits both parent boundaries
    When a helper requests No sandbox or Never ask under that parent
    Then Clubhouse refuses the launch because it exceeds the parent's boundary
    When a parent leaves an axis unset and the helper asks for a value above its Access ceiling
    Then Clubhouse refuses the launch for exceeding the helper's Access ceiling

  Scenario: Structured rate limits name windows by duration and mark exhaustion conservatively
    Given Codex returns rate-limit windows in either order with durations of one week and five hours
    When Desktop reads the rate-limit snapshot
    Then the one-week window is recorded as weekly and the five-hour window as five-hour
    And reset timestamps in seconds are converted consistently
    When Codex reports that a rate limit was reached without naming which window
    Then Desktop marks the fullest window exhausted, or records an exhausted window if none were listed
    When Codex reports that authentication is required to read rate limits
    Then Desktop treats plan limits as not applicable for that login
