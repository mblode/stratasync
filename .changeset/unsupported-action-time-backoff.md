---
"@stratasync/core": patch
"@stratasync/client": patch
"@stratasync/transport-graphql": patch
---

Tighten recovery from actions a client predates, and close a rejection race:

- The re-bootstrap an unsupported action forces is rate-limited by time. The first runs at once; each further one waits 5 s, doubling to 5 min. Only ten minutes without an unsupported action reset the backoff. An ordinary packet applying in between no longer does, so a newer server that mixes unknown actions into ordinary writes cannot force one snapshot per action.
- A rejected transaction now holds the outbox originals lock through its `failed` write, its rollback and its removal. A rebase can no longer patch the stored original of a transaction that is being rolled back from a stale copy, which left the client showing a value the server had overwritten.
- The WebSocket transport ignores unsupported actions at or below the subscription's cursor, so a leftover frame no longer forces an extra re-bootstrap. Within a frame or packet, an unsupported action wins over a malformed one wherever each sits (`parseDeltaPacket` included).
- Conformance: vectors now pin whether a throwing case is an unsupported action or malformed (`error`), and the `unsupported-action-rebootstraps` scenario pins the re-bootstrap and its backoff. The Swift and Kotlin SDKs implement the same contract instead of reconnecting forever or stopping with an error, and Kotlin skips deltas for unregistered models.
