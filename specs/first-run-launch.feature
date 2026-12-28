Feature: First run and launch
  On Desktop, a person can choose how to recover from a crash loop,
  get started on a fresh install, and return to existing work.

  Scenario: The local startup choice works when startup status is unavailable
    Given Clubhouse is recovering from repeated startup crashes
    And the paired startup status service cannot start
    When I open Clubhouse
    Then I can still choose between Safe Mode and a normal retry
    When I choose to retry normally
    Then Clubhouse continues with a normal launch

  Scenario: A slow startup status service cannot choose for me
    Given Clubhouse is recovering from repeated startup crashes
    And the paired startup status service is slow to start
    When I open Clubhouse
    Then I can make the local startup choice without waiting for that service
    And startup waits for my answer even if the service gives up
    When I choose Safe Mode
    Then Clubhouse continues in Safe Mode

  Scenario: Quitting retires the pending startup choice
    Given Clubhouse is waiting for my choice between Safe Mode and a normal retry
    When I quit Clubhouse before answering
    Then that launch ends without opening a workspace
    And a late answer cannot resume it

  Scenario: A fresh profile opens the new-user tour
    Given I have never opened Clubhouse on this profile
    And I have no projects
    When I open Clubhouse
    Then the new-user welcome tour opens
    When I move forward and then back
    Then I return to the welcome page
    And the tour offers Get started as its last stop

  Scenario: A dismissed tour stays dismissed and can reopen from Help
    Given the new-user tour is open and I have no projects
    When I dismiss the tour
    Then the main workspace shows the welcome page with steps to get started
    When I reopen Clubhouse
    Then the tour stays closed
    When I open the welcome tour from Help
    Then the new-user tour starts from the welcome page

  Scenario: An upgrade with saved projects keeps existing work within reach
    Given Clubhouse has saved projects
    And the current welcome tour has never opened on this profile
    When I open Clubhouse after upgrading
    Then I see the returning-user tour
    And the tour omits the Get started stop for an empty workspace
    When I leave the tour and open a saved project
    Then the project renders its workspace
    And I can visit Settings and Help and return to the project
    When I reopen Clubhouse and select that project again
    Then its workspace is still available
