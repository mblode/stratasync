---
"@stratasync/client": patch
---

Fix three ways a client could stop matching the server:

- A write whose send failed at the transport while the socket stayed up now retries on its own, with backoff from 1 to 30 seconds. Before, it waited for the next write, reconnect or restart.
- When the server rejects a write, the rollback no longer reverts a field that a later pending write to the same row has since set. That later write takes over the original value, so rolling it back still restores what the server holds.
- A failed outbox replay during reconnect no longer stops the delta stream from reopening. Before, the client missed every later server change until the connection changed again.
