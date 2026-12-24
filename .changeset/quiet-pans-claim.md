---
"@stratasync/client": patch
---

Don't send a row twice when an outbox replay reads it before its storage write returns.
