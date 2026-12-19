---
"@stratasync/core": patch
---

Bring the native SDKs' unsupported-action handling in line with the TypeScript client:

- Kotlin: an engine stopped by an error now forgets the unsupported-action backoff, as `stop()` does. Before, an app that called `start()` again after an error (without `stop()`) found its first unknown action waiting on a backoff left over from the failed run. The TypeScript client only begins a new run after `reset()`, which clears the backoff. A group change still keeps it.
- Kotlin: when a packet carries no `lastSyncId`, the watermark derived for it no longer counts an unknown action the decoder set aside. `Wire.packet`, `parseDeltaPacket` and the Swift decoder already derived it from the decoded actions only.
- Swift: the unknown action that triggers a re-bootstrap now counts as seen, like any seen while one is owed. A snapshot that started before that action and lands below it re-bootstraps again (on the backoff) instead of leaving the cursor below the action. A failed re-bootstrap's retry carries it too.
- Conformance: a `parseDeltaPacket` vector pins that a dropped unsupported action does not count toward a derived watermark.
- CI now builds the Lean models in `verification/lean` and fails on any `sorry`.
