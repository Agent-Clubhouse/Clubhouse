Feature: Quota pacing and reserves
  Auto can prefer eligible work before quota resets while protecting saved reserves.
  Desktop assesses quota pacing and calculates projections.
  Clubhouse Go reads the host's projections and displays them while current.

  Scenario: A five-hour window can protect the reserve before weekly quota runs low
    Given a provider reserves 20% in each applicable window
    And its weekly usage is 30% while its five-hour usage is 80%
    When an Auto helper is requested
    Then the provider is held back at its reserve
    And the explanation identifies the five-hour window

  Scenario: An earlier reset can take precedence within reserves
    Given reset-aware routing is enabled with a 20% reserve
    And neither provider has a qualifying burn forecast
    And Claude Code has used 40% of its weekly limit, which resets in 12 hours
    And Codex has used 20% of its weekly limit, which resets in four days
    When an Auto helper is requested
    Then it chooses Claude Code for its approaching reset
    And the choice still accounts for the saved reserve

  Scenario: An unreadable short window does not count as a weekly-only plan
    Given two plans have the same weekly usage and approaching reset
    And one normally reports a five-hour window that cannot be read
    And the other has only a weekly window
    When Desktop assesses quota pacing
    Then only the weekly-only plan gets the weekly-only pacing assessment

  Scenario: The short-window ratio explains weekly allowance at risk
    Given a plan has two hours until both its weekly and five-hour limits reset
    And its usable weekly allowance needs more than two short-window equivalents
    When Desktop uses the default three-to-one ratio to assess pacing
    Then the assessment identifies weekly allowance at risk of going unused
    And it marks the approaching reset as urgent

  Scenario: A quota projection expires as the reading ages
    Given three recent weekly readings from the same reset window show a steady rate
    When Desktop calculates a projection using the last two hours of readings
    Then Clubhouse Go displays the host's projected amount used at reset
    When the newest reading is more than 30 minutes old
    Then Clubhouse Go no longer displays that projection as current

  Scenario: A reset needs a fresh reading before a reserve can admit work
    Given a provider had reached its reserve in a five-hour window that has just reset
    When Auto checks the provider before a fresh reading arrives
    Then the provider is held back because its quota is incomplete
    When a fresh reading for the new window shows usage below the reserve
    Then the provider can accept a new Auto helper

  Scenario: A reading ahead of the desktop clock leaves weekly quota unknown
    Given a provider reports 5% weekly usage with a reading time one minute ahead of the desktop clock
    And there are no other quota readings
    When Desktop checks the provider's quota
    Then it shows unknown quota and marks the weekly reading as incomplete
    And it shows neither a weekly usage value nor a last reading time

  Scenario: A weekly-only plan does not need a short-window ratio
    Given a plan reports only a weekly limit with 30% used
    And the weekly window resets in 12 hours
    When Desktop assesses its quota pacing
    Then the assessment identifies the approaching weekly reset without a short-window ratio

  Scenario: A low-usage pool with days remaining is not falsely demoted by a brief fixed burst
    Given reset-aware routing is enabled with a 10% reserve
    And one provider has used 1% of its weekly limit with five days remaining and a brief fixed burst
    And another provider has used 55% of its weekly limit with five days remaining
    When an Auto helper is requested
    Then it chooses the low-usage provider with positive steerable headroom
    And it does not mark that provider as having no steerable headroom

  Scenario: A helper burst leaves the pool furthest behind weekly pace eligible
    Given reset-aware routing keeps a 10% reserve and all three forecasts qualify
    And Claude Code has used 61% with 34 hours left and six active helpers
    And Gemini has used 51% with 68 hours left and Codex has used 16% with 144 hours left
    When Auto compares the weekly allowances after accounting for fixed work
    Then it chooses Claude Code despite the recent burst of helper work

  Scenario: A busy short window holds back the earliest reset even without burn history
    Given reset-aware routing keeps a 10% reserve and no burn forecasts are available
    And Claude Code has used 61% with 34 hours left but its five-hour usage is 80%
    And Gemini has used 51% with 68 hours left and Codex has used 16% with 144 hours left
    When Auto chooses a provider
    Then it prefers Gemini behind weekly pace over Codex ahead of pace

  Scenario: Weekly slack grows steadily across the final two days
    Given a weekly-only plan with a 10% reserve stays at 60% used
    When Desktop assesses the plan with 49, 48 and 47 hours left
    Then the weekly allowance at risk grows from 375 to 429 to 482 basis points
