Feature: Project Overview dashboard
  As someone opening a project in Clubhouse
  I want to start work and see what is happening at the project root
  So I can find the next action without opening several panes

  Scenario: See only the items in this project that need my attention
    Given a project has a permission request and an agent waiting for input
    And a different project has an agent with an error
    When I open Overview
    Then Needs you shows this project's request and waiting agent
    And selecting the request opens its review
    And selecting the waiting agent opens that agent
    When those items are resolved
    Then the Needs you strip disappears

  Scenario: Find working and sleeping agents
    Given a durable agent and a quick helper are active in this project
    And another durable agent is asleep
    When I open Overview
    Then I can see the live agents and their branch and status
    And the sleeping agent is behind a collapsed disclosure
    When I expand the disclosure and select the sleeping agent
    Then that agent opens

  Scenario: See recent pull requests without idle network requests
    Given this GitHub repository has an open, a draft and a recently merged pull request
    When I open Overview
    Then the newest updates are first, with pull request and check states
    And I can open a pull request on GitHub
    When I leave Overview idle
    Then the pull request feed makes no more requests
    When I refresh after the refresh cooldown
    Then the feed is read again

  Scenario: Keep Overview useful when pull requests are unavailable
    Given one repository has no GitHub remote
    And a second repository has a GitHub remote but GitHub cannot be reached
    When I open the local repository
    Then I see a local repository note and no GitHub request is made
    When I open the GitHub repository
    Then I see an unavailable note with a Retry action
    And the local branch and commits remain visible

  Scenario: Check the repository pulse and go to Changes
    Given a project has a current branch, local edits and recent commits
    When I open Overview
    Then I see the current branch, uncommitted changes and at most five recent commits
    And I can open Project settings or Group projects from the repository card
    When I select Changes there
    Then the project shows the Changes view

  Scenario: Open a recent sealed artifact in its owning agent
    Given agents in this project and another project have saved artifacts
    When I open Overview
    Then I see only sealed artifacts in this project, newest first
    And I can see each artifact's owning agent and version
    When I select an artifact
    Then its owner opens with the Artifacts panel showing that artifact version
