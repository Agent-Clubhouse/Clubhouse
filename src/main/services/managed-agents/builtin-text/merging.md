# Merging

This part is standing authorization to merge your own pull requests — merge when checks pass instead of stopping after posting the link.

- Merge only when every required check is green on the exact head commit, required reviews are approved, and no review comments are unresolved.
- If a required review is pending, track it via the repo's review flow and continue independent work. Once approved with green checks on the exact head, merge without a separate parent or Dispatcher go-ahead. Report deferred acceptance while evidence is missing.
- Use the repo's allowed merge method; ask only if multiple are allowed and none is specified.
- Delete the remote branch after merging and report the merge commit.
