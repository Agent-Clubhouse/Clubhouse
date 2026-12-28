Feature: Handoffs and transfers
  Review an offer to continue a task and apply the agreed work in a receiving worktree.

  Scenario: Making an offer requires permission from the sender
    Given an agent has prepared a worktree handoff to a connected agent
    And its permission to offer the handoff is Off
    When the sender tries to make the offer
    Then Clubhouse refuses it
    And the receiver has no offer to review
    And the sender's worktree is still available

  Scenario: The receiver needs permission to accept an offer
    Given an authorized sender has made a worktree handoff offer
    And the intended receiver's permission to accept and apply is Off
    When the receiver tries to accept it
    Then Clubhouse refuses the acceptance
    And the handoff remains offered without transferring files

  Scenario: A declined offer stays declined after relaunch
    Given the intended receiver has a handoff offer to review
    When the receiver declines it with a reason
    And Clubhouse relaunches
    Then both participants can still see the decision
    And a later attempt to accept that offer is refused
    And no transfer starts for the declined offer

  Scenario: Acceptance is recorded before transfer starts
    Given the intended receiver can accept a worktree handoff
    When the receiver accepts the offer
    Then the handoff shows that it has been accepted for that receiver
    And it has no transfer progress until transfer work begins

  Scenario: Applied work is available in a fresh receiving worktree
    Given the receiver accepted a prepared worktree handoff
    And the transfer is authorized and all file checks pass
    When Clubhouse finishes applying the work
    Then the receiving agent gets the brief and the location of the fresh worktree to continue in
    And the fresh worktree contains the agreed files
    And the sender's branch and worktree stay in place

  Scenario: A link that leads outside the receiving worktree is refused
    Given a worktree handoff contains a relative link
    And following another link on its route would take it outside the receiving worktree
    When Clubhouse validates the files for application
    Then Clubhouse refuses the unsafe link

  Scenario: A stalled transfer reports failure
    Given Clubhouse is copying files for an accepted handoff
    When copying makes no progress for five minutes
    Then the handoff fails with a reason
    And the participants can see that the work has not been applied

  Scenario: Revoking permission after acceptance stops the transfer
    Given the receiver accepted an authorized worktree handoff
    When I withdraw the receiver's permission to accept and apply before transfer starts
    Then the next transfer attempt fails for the changed permission
    And no applied worktree is reported
