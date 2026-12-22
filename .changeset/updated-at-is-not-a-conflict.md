---
"@stratasync/core": patch
"@stratasync/client": patch
"@stratasync/conformance": patch
---

Keep a pending edit when another client changed different fields of the same row. Both writes stamp `updatedAt`, and rebase counted that as a shared field, so the pending edit was dropped as a conflict. Two edits to the same field still conflict. The Swift and Kotlin SDKs follow the same rule.
