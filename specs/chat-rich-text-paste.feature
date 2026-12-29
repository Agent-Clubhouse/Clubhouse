Feature: Chat composer rich-text paste
  Pasting formatted content into the chat composer converts supported structure
  into clean Markdown text while keeping untrusted markup inert and leaving
  plain-text and code pastes untouched.

  Scenario: Apple Notes rich text paste preserves headings, emphasis, nested lists, and paragraphs as Markdown
    Given the chat composer is ready for input
    When I paste formatted notes copied from Apple Notes
    And the copied notes contain a heading, bold text, italic text, strikethrough text, separate paragraphs, and a nested bullet list
    Then the composer inserts Markdown preserving the heading level, emphasis markers, and paragraph separation
    And nested list items keep their two-space indentation under their parent items
    And no formatted rich-markup elements are inserted into the composer

  Scenario: Microsoft Word paste strips document wrapper metadata while keeping links and tables as readable Markdown
    Given the chat composer is ready for input
    When I paste a formatted Microsoft Word selection containing wrapper styles, a web link, and a multi-column table
    Then the composer excludes the document wrapper metadata and style declarations
    And the web link appears as a Markdown link
    And the table appears as a readable pipe table with literal pipe characters escaped inside cells
    And no raw table or style elements appear in the composer

  Scenario: Google Docs paste ignores the non-bold document wrapper and preserves real emphasis and links
    Given the chat composer is ready for input
    When I paste a Google Docs selection wrapped in an unbolded document container
    And the selection contains normal prose alongside bold phrases, italic phrases, and a web link
    Then the composer does not wrap the surrounding normal prose in bold markers
    And only the genuinely emphasized phrases and link are formatted as Markdown
    And no formatted markup elements appear in the composer

  Scenario: Web and Slack rich paste converts links, inline code, fenced code blocks, quotes, and dividers to Markdown
    Given the chat composer is ready for input
    When I paste formatted web or Slack content containing a web link, inline code, a language-tagged code snippet, nested quotes, and a horizontal divider
    Then the composer inserts a Markdown link, an inline code span, a fenced code block with its language label, nested quote prefixes, and a divider line
    And no raw link, code, quote, or divider markup elements appear in the composer

  Scenario: Code editor and terminal syntax-highlighted paste preserves raw plain text verbatim
    Given the chat composer is ready for input
    When I paste syntax-highlighted source code copied from a code editor or terminal
    And the copied markup highlights keywords with bold or italic colors
    Then the composer inserts the plain source text verbatim
    And keyword highlighting is not converted into Markdown emphasis
    And existing underscores and asterisks remain unescaped

  Scenario: Malicious HTML and unsafe link schemes are stripped without injecting raw markup or scripts
    Given the chat composer is ready for input
    When I paste formatted content containing scripts, embedded frames, vector graphics, remote images, and links with unsafe schemes
    Then the composer drops all executable, embedded, and remote-image content
    And links with unsafe schemes keep only their readable label text without unsafe destinations
    And allowed web links remain valid Markdown links
    And no script, frame, image, or link elements appear in the composer

  Scenario: Unformatted HTML and paste-as-plain-text insert literal plain text without escaping existing syntax
    Given the chat composer is ready for input
    When I paste formatted content using paste as plain text
    Then the composer inserts the literal plain text verbatim
    And existing underscores, asterisks, headings, and brackets are not escaped
    And unformatted rich markup without semantic formatting also falls back to literal plain text

  Scenario: Oversize clipboard HTML bypasses rich conversion and falls back safely to plain text
    Given the chat composer is ready for input
    When I paste clipboard content whose rich markup exceeds the safety size limit
    Then the composer bypasses rich conversion
    And the plain-text fallback is inserted cleanly without stalling the composer
    And no rich markup elements appear in the composer
