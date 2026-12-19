---
"@stratasync/core": patch
---

Swift unsupported-action re-bootstrap fixes:

- A `start()` that failed after scheduling an unsupported-action re-bootstrap left the task's handle set (the task exited because the client was no longer running), and could leave a begun re-bootstrap marked as owed. The next `start()` then met the action again but never re-bootstrapped, so the cursor stayed below it until `stop()`. A failed start now cancels that re-bootstrap and hands it to the next `start()`, which runs it if the cursor is still below the action. The backoff strikes are kept.
- A re-bootstrap whose backoff wait ends after another bootstrap (a cursor-too-old or group-change one) has already moved the cursor to or past the unknown action is skipped, rather than fetching the same snapshot again.
- Docs: the Kotlin README, the Swift README and the sync-protocol page say that restarting after an error is the host's job, including the backoff between attempts.
- CI pins elan to a tagged release and checks the Lean models with `#print axioms` (only `propext`, `Classical.choice` and `Quot.sound` are allowed) in place of a word search of the sources.
