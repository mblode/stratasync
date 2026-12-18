---
"@stratasync/core": patch
"@stratasync/client": patch
"@stratasync/transport-graphql": patch
---

Fix four ways a client could lose or stall on server changes:

- A delta packet holding an action type this client predates was dropped by the WebSocket transport, and the next packet moved the cursor past it, so its changes were lost for good. The parser now raises `UnsupportedSyncActionError` (`code: "UNSUPPORTED_SYNC_ACTION"`) for a well-formed action it cannot apply, the transport fails the stream on it, and the client applies none of the packet, keeps its cursor, reports a `syncError` naming the action, and re-bootstraps. If the stream fails the same way again before any packet applies, the next re-bootstrap waits 5 s, doubling to 5 min.
- The outbox reset its retry backoff whenever the server answered, even when the answer left a transaction out, so that transaction was retried every second forever. The backoff now resets only when every transaction in the batch got a result.
- A rebase of a pending write's `original` could overwrite the field a rejected earlier write had just handed it, so rejecting the later write restored a value the server never held. The hand-off and the rebase now read and write originals under one lock.
- A failed outbox replay after a re-bootstrap stopped the delta stream from reopening. The error is now reported and the stream reopens.
