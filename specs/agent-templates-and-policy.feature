Feature: Agent templates and execution policy
  Reuse agent setups and review the resulting execution settings before
  applying template changes to agents already using them.

  Scenario: A managed agent inherits setup from its template
    Given a saved template includes instructions and execution choices
    When I create a durable managed agent from it
    And I supply an explicit model without changing the execution choices
    Then the agent receives the template's instructions and execution choices
    And the agent uses the model I chose

  Scenario: Full Access can still run with an explicit read-only sandbox
    Given I am configuring a Codex chat agent with Full Access on a supported Codex installation
    When I choose Read only and leave approval policy at its default
    Then the agent launches with a read-only sandbox
    And its default approval policy is Never ask
    When I change its approval policy to Ask when needed for a later start
    Then that start uses Ask when needed with the same read-only sandbox

  Scenario: A quick template with execution overrides is refused
    Given a template carries an explicit sandbox or approval policy
    When I try to use it as a quick agent template
    Then Clubhouse reports that quick templates cannot apply those choices
    And the quick agent does not start

  Scenario: Previewing a push leaves consumers and the saved template untouched
    Given a saved template has two agents using it
    When an authorized agent previews a template edit for one selected consumer
    Then the preview lists the overall template changes
    And it shows how many of the total changes apply to each consumer, with skip notes where available
    And the saved template and both agents remain as they were

  Scenario: One consumer's retained Access blocks the whole push
    Given a template and its first consumer use Ask first Access
    And the first consumer has explicitly chosen Ask for untrusted commands
    And its second consumer has retained Full Access
    And both consumers are connected and the caller has the required grants for the push
    When an Ask first caller tries to push a read-only sandbox to both consumers
    And the edit makes no change to the template's Access
    Then the push is refused because of the second consumer's resulting settings
    And neither consumer nor the saved template changes

  Scenario: A partial push is checked against the consumer's retained policy
    Given a consumer has a saved Never ask approval policy
    And the caller can request workspace writes with Ask when needed approval
    When the caller pushes a workspace-write sandbox without changing approval policy
    Then Clubhouse refuses because the resulting policy includes Never ask
    And the consumer's sandbox and approval policy stay as they were

  Scenario: Clearing a policy choice is checked against inherited defaults
    Given an Ask first Codex terminal agent has an explicit read-only sandbox and Ask when needed approval saved
    And a template push would clear its approval override and could inherit Never ask from the host
    When the caller lacks authority for Never ask
    Then Clubhouse refuses the reset
    And the saved approval choice is preserved
    When a Full Access caller with the required grants pushes the same reset
    Then the agent's approval policy returns to its inherited default
    And the explicit read-only sandbox is preserved

  Scenario: A policy change during a push is checked again before applying settings
    Given a caller previews a template push to a consumer within the caller's authority
    And the consumer's retained Access becomes Full Access during the push
    When Clubhouse reaches the settings write
    Then the write is refused if the caller lacks Full Access
    And the consumer keeps its current sandbox and approval policy
