Feature: Group project board and authority
  A network copy shows the board held by the owning computer.
  The owner decides whether a proposed board change can take effect.

  Scenario: An offline board post waits for its owning computer
    Given a network group project has a copy on another computer
    And the owning computer is offline
    When I post an update from the copy
    Then the post is reported as waiting for the owning computer
    And I have no confirmation that it was published
    When the owning computer reconnects and accepts the post
    Then the board shows the post
    And the operation shows as applied
    And a refreshed copy shows the same post

  Scenario: A queued change is checked against the owner's current policy
    Given a network group project has a copy on another computer
    And an agent's proposed post is waiting while the owner is offline
    When the owner changes its policy to refuse that post
    And the computers reconnect
    Then the owner refuses the waiting post
    And the copy reports the refusal with its reason
    And the post does not appear on the board
    When the copy refreshes the board
    Then it still shows the owner's existing posts

  Scenario: A copy cannot clear the owner's board
    Given a network group project has posts on its board
    And I am viewing its copy from another computer
    When I try to clear the entire board from the copy
    Then Clubhouse says that only the owning computer can clear it
    And the original posts remain visible on the host
    And the copy has no board clear waiting to be sent
    When the copy catches up with the owner
    Then the posts still appear in the copy

  Scenario: A board notice follows the group's delivery and wake permissions
    Given a sleeping durable member has a session it can resume
    And the group allows delivery but has turned off waking members
    When an authorized sender posts to that member's inbox
    Then the post is visible on the board
    And the member stays asleep with the post held for it
    When the member resumes its session
    Then the held post can be delivered under the group's current permissions
    And its appearance on the board alone does not count as the member reading it

  Scenario: A repeated delivery does not publish a board post twice
    Given the owner has accepted a post from another computer
    And that computer did not receive the answer
    When the same operation reaches the owner again
    Then the owner treats it as the same post
    And the board contains one copy of the post
