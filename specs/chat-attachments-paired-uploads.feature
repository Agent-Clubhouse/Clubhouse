Feature: Paired chat uploads
  Clubhouse Go uploads an image before sending it in a message.
  The paired host checks the upload and checks its availability again at send time.

  Scenario: The paired host enforces its advertised image size limit
    Given the paired host advertises a maximum image upload size
    And the destination agent accepts images
    When a paired client uploads a supported still image at that limit
    Then the host accepts the upload
    And it reports the fitted image type, size, and dimensions
    And the image is available to attach to a message at no more than 3.75 MiB
    When the paired client uploads a supported image one byte over that limit
    Then the host refuses the upload as too large

  Scenario: An image upload belongs to its sending device and destination agent
    Given I uploaded an image from Clubhouse Go for one agent
    When another paired device tries to send that upload to the same agent
    Then the host refuses the send because the attachment is unavailable
    When I try to send that upload to a different agent
    Then the host gives the same refusal
    When I send it to the original agent from the original device
    Then the host accepts the attachment

  Scenario: The host checks image support again when sending
    Given I uploaded an image while the destination agent accepted images
    When the agent no longer accepts images and I try to send the upload
    Then the host refuses the send and explains that images are unsupported
    And the earlier upload success does not count as a sent message

  Scenario: An image upload is checked by its bytes
    Given the destination agent accepts images
    When a paired client uploads non-image bytes declared as PNG
    Then the host refuses the upload as an unsupported image
    And it offers no attachment to send
    When the paired client uploads PNG bytes with that declared type
    Then the host accepts the image

  Scenario: An image can be sent without accompanying text
    Given I uploaded a supported image for a running chat agent
    When I send the image with an empty message body
    Then the conversation shows a message with the image
    And I do not have to supply a caption

  Scenario: A host restart makes a staged upload unavailable
    Given I uploaded an image but have not sent it in a message
    When the paired host restarts and the destination agent is ready again
    And I try to send the earlier upload
    Then the host refuses the send because the attachment is unavailable
    And the earlier upload cannot be used in another message
    When I upload the image again and send the new upload
    Then the host accepts the attachment
