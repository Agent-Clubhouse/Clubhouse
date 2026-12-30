Feature: Browser panel and an agent's tools for its own tab
  A person and an agent can explore a site together in the agent's Browser tab.
  Tabs are labeled by page title, and the agent reads and uses only the tabs in
  its own panel, within two permissions and until the person takes over.

  Scenario: Browser tabs show the page title without trusting it
    Given a Browser tab whose page sets its own title
    When the tab is labeled and the agent later opens an address
    Then the tab shows the cleaned page title instead of the raw address
    And opening the same address returns to that tab
    And a page titled like another address is never used as that address

  Scenario: The Browser toolbar has icon navigation and no page comments
    Given an open Browser tab
    When the toolbar is shown
    Then Back, Forward and Reload are labeled icon buttons beside the address
    And there are no comment or page note controls

  Scenario: Sites see an ordinary desktop Chromium browser
    Given the browser identity Clubhouse would send by default
    When a page loads in the Browser panel
    Then the Clubhouse and Electron names are removed
    And the operating system and Chromium version stay truthful

  Scenario: A page snapshot leaves private values out
    Given a page with a sign-in form, a filled field, cookies and a sign-in link
    When the agent takes a page snapshot
    Then it gets a short list of visible links, buttons and fields marked as untrusted page data
    And passwords, typed text, cookies, stored data and sign-in tokens are not in it

  Scenario: Snapshot references stop working when the page changes
    Given the agent has a page snapshot with a reference to a button
    When it clicks by that reference before and after the page reloads
    Then the first click reaches the button
    And the second is refused and asks for a new snapshot

  Scenario: Reading and using a page are separate permissions
    Given an agent with an open Browser tab
    When the person turns off reading or using browsers for it
    Then the tools behind that permission disappear and refuse a call
    And the tools behind the other permission still work

  Scenario: Take over pauses every Browser tool at once
    Given an agent is working in its Browser tab
    When the person takes over the tab
    Then every tool, including scrolling and snapshots, is refused until Hand back

  Scenario: An agent reaches only the Browser tabs in its own panel
    Given Dispatcher Chat has permission to read and use browsers
    When it tries its own tab, another agent's tab, a canvas browser and an app window
    Then only its own tab is available
    And it follows the Browser permissions set for the Dispatcher

  Scenario: Page changes by script wait for approval
    Given an agent wants to run script in its Browser tab
    When the script is anything but a simple known read
    Then a person reviews it before it runs, and a refusal runs nothing
    And only web addresses can be opened, never script, browser or file addresses
