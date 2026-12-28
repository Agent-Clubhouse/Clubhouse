Feature: Storage durability and migration safety
  Persisted settings, agent records, notes, and quota history uphold atomic
  replacement, rollback, concurrency, fail-closed validation, and schema
  tolerance guarantees that any future storage backend must preserve.

  Scenario: A failed save leaves committed settings intact and later retries succeed
    Given a settings store uses rollback-on-failure with a confirmed saved value
    When saving an updated value fails during atomic replacement
    Then the save rejects with the write error
    And the in-memory cache, display snapshot, and disk file still show the last confirmed value
    And no settings audit entry is recorded for the failed save
    When storage writes succeed again and the same update is retried
    Then the new value is confirmed in memory and on disk after reload

  Scenario: Consecutive failed optimistic saves restore the last confirmed state
    Given a settings store publishes pending saves optimistically with rollback enabled
    And the last confirmed value is saved on disk
    When two overlapping saves are started and both fail to replace the file
    Then the in-memory cache and display snapshot roll back to the last confirmed value
    When a first overlapping save succeeds and a second save fails
    Then rollback restores the first succeeded save rather than an older value

  Scenario: Concurrent settings updates serialize without losing earlier edits
    Given a settings store holds a confirmed counter and a list of entries
    When multiple updates run concurrently against the same store
    Then every update runs against the previous committed result in order
    And reloading from disk shows every update applied with none lost

  Scenario: Corrupt or unreadable agent execution settings fail closed on launch
    Given a project has saved agent records or a backup file on disk
    When the primary agent file has invalid JSON, a non-array root, duplicate IDs, an unknown sandbox, or a null approval policy
    Then a launch lookup fails closed instead of guessing defaults
    And leaves both the primary file and backup file untouched
    When the primary agent file is missing while a valid backup exists
    Then a launch lookup still fails closed until the user explicitly restores the backup

  Scenario: Unreadable settings files are copied aside once per distinct broken payload
    Given a settings file contains corrupt bytes on disk
    When the store loads for the first time
    Then it preserves the broken bytes in a recovery copy and returns defaults
    When the store reloads the same broken bytes again
    Then it keeps the existing recovery copy without creating a duplicate
    When different corrupt bytes appear and the store loads again
    Then it preserves the new bytes in a numbered recovery copy without overwriting the first

  Scenario: Concurrent note appends keep one heading, escape headings, scrub secrets, and cap size
    Given a Scribe has no notes file yet
    When several notes are appended concurrently, including embedded markdown headings and a recognizable secret
    Then the resulting file has exactly one top-level title heading
    And every note body appears cleanly with embedded headings escaped and the secret redacted
    When a note exceeds the single-note limit or would push the file past its byte cap
    Then the write is refused without truncating or damaging the existing notes

  Scenario: Reload preserves unknown fields and migrates legacy quota history safely
    Given a persisted settings record contains an unknown field from a newer schema
    When the store reloads and saves an unrelated change
    Then the unknown field survives intact without data loss
    When quota history loads a mix of legacy three-tuple samples, current samples, and malformed entries
    Then valid legacy and current samples remain readable while malformed entries are dropped

  Scenario: Empty or reset storage initializes cleanly without fabricating records
    Given a fresh profile and project directory contain no settings or agent files
    When Clubhouse inspects and loads the empty stores
    Then passive reads report missing settings and an empty agent list with no backup offered
    And loading settings returns defaults without creating a recovery copy or writing spurious files
    When in-memory caches are reset and reloaded
    Then the stores still initialize cleanly to the same empty defaults
