---
paths:
  - 'src/engine/egress-proxy.ts'
  - 'src/engine/playwright.ts'
tags: [egress, proxy, socks, ssrf, websocket, allow-private]
created: 2026-12-26
last-updated: 2026-12-26
---

# Egress Proxy

Settled decisions about the SOCKS5 proxy that checks every connection of the scan browser.

## Key Rules

- Don't add an option for a host's own outbound proxy (owner's decision, 2026-12-26). In the default posture Chromium uses only the engine's proxy and ignores the system's proxy settings. A host that must use its own proxy sets `allowPrivateNetworks`, which keeps the system settings but also allows private targets.
- Rejected with that decision: an `upstreamProxy` option, because the upstream proxy resolves the names and the engine could not check the final address, and an off switch, because it reopens the WebSocket and DNS rebinding gaps.
