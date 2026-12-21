---
"@atproto/common": patch
---

Do not let a sink that is already destroyed, such as the response of a client that went away, stall `fanOut`.
