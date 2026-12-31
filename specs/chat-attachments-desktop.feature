Feature: Desktop chat attachments
  Desktop checks files when I attach them and checks them again when I send.
  The kind of attachment an agent receives depends on its chat capabilities.

  Scenario: Desktop accepts a file at the size limit
    Given I have an ordinary file of exactly 20 MiB
    When I attach it to a Desktop chat and send the message
    Then the agent receives it as a file
    When I try to attach an ordinary file of 20 MiB plus one byte
    Then Desktop refuses the attachment and explains the size limit

  Scenario: A selected image can be sent as a file
    Given the running agent cannot take images in chat
    And I have a supported image saved on disk
    When I select that image as an attachment and send
    Then the agent receives a file attachment it can open
    And the message has no inline image

  Scenario: Desktop rechecks image support when sending a pasted image
    Given I pasted a supported image into a Desktop chat while the running agent accepted images
    When the agent stops accepting images before I send the message
    And I try to send the message
    Then Desktop explains that this agent cannot take images
    And the message is not sent

  Scenario: A deleted file is refused when the draft is sent
    Given I attached a file to a Desktop chat draft
    When the file is deleted before I send
    And I try to send the draft
    Then Desktop reports that the attachment moved or was deleted
    And the message is not sent with an unavailable attachment

  Scenario: A message can carry ten attachments
    Given I have ten small files attached to a chat draft
    When I drop an eleventh file into the draft
    Then Desktop explains that a message can carry at most ten attachments
    And only the ten files already attached are shown in the draft
    When I send the draft
    Then those ten files are included in the message

  Scenario: A folder cannot be attached as a file
    Given I have a folder that contains files
    When I drop the folder into a Desktop chat
    Then Desktop refuses the folder and explains that only files can be attached
    When I select an individual file from the folder
    Then the file can be attached if it fits the size limit

  Scenario: Desktop fits large still images and enforces the source limit
    Given a running agent accepts images
    And I have a supported still image larger than 3.75 MiB and no larger than 25 MiB
    When I paste, drop, or select that image in Desktop chat
    Then Desktop stages an image no larger than 3.75 MiB
    And a selected or dropped original file stays intact
    When I try to attach a supported image larger than 25 MiB
    Then Desktop refuses the image and explains the source size limit
