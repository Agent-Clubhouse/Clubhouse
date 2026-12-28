Feature: Canvas and popouts
  Arrange workspace cards on canvases and keep a working view open in a separate window.

  Scenario: A saved canvas restores its layout after relaunch
    Given I have arranged two agent cards on a named canvas
    And I have panned and zoomed the canvas
    When Clubhouse finishes saving and I relaunch it
    Then the canvas is available under the same name
    And the cards return in their saved positions and sizes
    And the canvas opens at its saved pan and zoom

  Scenario: Switching canvases restores each canvas's own view
    Given I have two canvases with different cards and zoom levels
    When I move a card on the first canvas and switch to the second
    Then I see the second canvas's cards at its own zoom
    When I return to the first canvas
    Then the moved card is in its new position
    And the first canvas is still at its own zoom

  Scenario: Undo puts a deleted canvas back with its layout
    Given I have a named canvas with agent cards and a wire between them
    And no other canvas uses that wire
    When I delete the canvas with Undo available
    Then the canvas is removed from the canvas list
    When I undo the deletion
    Then the canvas returns to its previous place in the list
    And its cards, viewport, and wire are restored

  Scenario: Opening the same agent again brings its window forward
    Given an agent already has a separate window open
    And that window is minimized
    When I open that agent in a separate window again
    Then the existing window comes forward
    And only one separate window is open for that agent
    When I open a different agent in a separate window
    Then both agents have their own windows

  Scenario: A separate agent window follows the agent's current status
    Given an agent is running in my project
    When I open its separate window
    Then the window shows that agent and its current status
    When the agent goes to sleep
    Then the separate window shows it as sleeping

  Scenario: Closing one popout leaves the work and other windows available
    Given I have separate windows open for two agents
    And both agents are listed in the main window
    When I close the first agent's separate window
    Then that window is removed from the open windows
    And the second agent's separate window stays open
    And both agents are still available in the main window
    When I open the first agent again
    Then a separate window shows that same agent

  Scenario: Opening a connected terminal brings its own canvas window forward
    Given a project canvas is open in a separate window
    And another canvas with the same name is open elsewhere
    When I open a terminal on that canvas from an agent's Connections card
    Then Clubhouse reveals the terminal in the project canvas window
    And brings that window forward after the terminal is revealed
    And the other canvas stays in its own window
