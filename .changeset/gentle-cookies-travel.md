---
"@atproto/oauth-provider": patch
---

Leave `Secure` off the CSRF cookie for an http issuer, so that signing in on `http://localhost` works in Safari.
