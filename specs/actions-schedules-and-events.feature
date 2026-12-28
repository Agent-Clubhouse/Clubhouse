Feature: Action schedules, event watches, and manual runs
  Actions turn a time or an observed change into a run with a visible result.

  Scenario: A weekday schedule advances to its next local time
    Given a reminder is enabled for 9 AM on weekdays
    And it is 8 AM on a Friday on this computer
    When the clock reaches 9 AM
    Then the reminder runs once
    And the run history shows a scheduled run
    And the next scheduled run is Monday at 9 AM local time

  Scenario: Missed schedules follow the selected catch-up policy
    Given each of three weekday reminders missed two scheduled mornings
    And one reminder skips missed times
    And one reminder catches up only the latest missed time
    And one reminder catches up each missed time
    When Clubhouse opens before the next scheduled time
    Then the first reminder records the skip without sending anything
    And the second runs once for the latest missed time
    And the third runs twice in scheduled order
    And all three show the same next scheduled time

  Scenario: A missed one-time Action runs at launch and leaves its history
    Given a one-time reminder was due while Clubhouse was closed
    When Clubhouse opens an hour after the due time
    Then the reminder runs once and its history explains that it ran late
    And the one-time Action is removed
    And the completed run remains in history

  Scenario: A delayed turn event uses the latest matching event across relaunch
    Given a reminder watches a particular agent finishing a turn with a thirty-second wait
    When that agent finishes a turn
    And the same agent finishes another turn twenty seconds later
    And Clubhouse relaunches five seconds after the second turn
    Then the reminder has not run at the first turn's original deadline
    When thirty seconds have elapsed since the second turn
    Then the reminder runs once
    And the run records the second turn as the cause

  Scenario: A sleeping-agent watch cancels when the agent wakes during the wait
    Given a reminder watches a running agent going to sleep and staying asleep for thirty seconds
    When the agent goes to sleep
    And the agent wakes again before the wait ends
    Then the reminder does not run when the wait ends
    And the history identifies the cancelled attempt

  Scenario: Run now records a manual run and keeps the next schedule
    Given the next scheduled reminder is at 9 AM
    When I choose Run now at 8 AM
    Then the reminder runs immediately
    And the history shows a manual run
    And the next automatic run remains at 9 AM
