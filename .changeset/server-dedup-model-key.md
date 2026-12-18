---
"@stratasync/server": patch
---

A resent transaction that races its original and loses on the model row's own unique key (an INSERT's primary key) now reports success with the original's sync id, instead of failing while the original committed.
