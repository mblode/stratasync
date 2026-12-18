---
"@stratasync/core": patch
"@stratasync/transport-graphql": patch
---

Close gaps in how clients recover from an action they predate:

- A group change wins over an unsupported action in the same packet. `parseDeltaPacket` (and with it the GraphQL transport's WebSocket and HTTP catch-up paths) used to fail the whole packet on the unknown action, so the client never saw the group change beside it: no quarantine, and rows the user may have lost access to stayed visible until a backed-off re-bootstrap. A packet that holds a group change (`G` or `S`) and no malformed action now decodes without the unsupported actions. The client then hides cached rows and re-bootstraps at once, and the snapshot carries the unknown actions' effect as rows. The Swift and Kotlin SDKs apply the same rule.
- Swift: a failed unsupported-action re-bootstrap is retried on the same backoff (5 s, doubling to 5 min). Before, the client sat in `.error` with its stream closed and stayed stale. A second sighting of an unknown action while that re-bootstrap is running (on the live stream and on catch-up, say) no longer counts as a second strike.
- Kotlin: a failed unsupported-action re-bootstrap is retried on the backoff instead of stopping the engine, and a group change no longer resets the backoff. Only `stop()` or ten quiet minutes reset it.
- Kotlin: a group-change re-bootstrap that fails (on the network, say) is retried after 5 s, as the TypeScript and Swift clients do, with cached rows still hidden. Before, it stopped the engine for good. `stop()` cancels the pending retry; the quarantine stays durable, so the next `start` still owes the re-bootstrap. An authentication failure still stops the engine.
- Conformance: new scenarios `group-change-beside-unsupported-action-quarantines`, `unsupported-action-at-or-below-cursor-is-stale` and `unsupported-action-retries-a-failed-rebootstrap`, and `parseDeltaPacket` vectors for a group change beside an unsupported action. Scenario actions may now be `G` or `S`.
