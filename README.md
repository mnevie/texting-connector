> **DECOMMISSIONED & ARCHIVED:** `mnevie/texting-connector` has been decommissioned and superseded by the unified Mnevie Desktop application ([`mnevie/messaging-connector`](https://github.com/mnevie/messaging-connector)).

# Mnevie Texting Connector

Open-source macOS Electron desktop app that reads Apple Messages (`chat.db` for iMessage, SMS, MMS, and RCS) locally on the user's Mac and sends policy-permitted events to the Mnevie Universal Ingestion API ([mnevie.com](https://mnevie.com)).

## Architecture Role & Untrusted-Client Posture

- **Local-only macOS `chat.db` reader:** Reads `~/Library/Messages/chat.db` strictly locally after user-granted Full Disk Access and sends only policy-permitted events over HTTPS (`https://ingest.mnevie.com/v1`) via `@mnevie/ingestion-client`.
- **Zero WhatsApp code:** Enforces strict separation from WhatsApp transports and legacy WhatsApp identifiers via `check:boundaries`.
- **Sibling repositories:** [`mnevie/connector-kit`](https://github.com/mnevie/connector-kit), [`mnevie/whatsapp-connector`](https://github.com/mnevie/whatsapp-connector).

## Platform Support Matrix

| Platform | Status | CI Runner |
|---|---|---|
| macOS 14+ (`arm64` / `x64`) | Target launch platform | `macos-latest` |

## Local Quickstart

```bash
pnpm install --frozen-lockfile
pnpm run lint
pnpm run typecheck
pnpm run test
pnpm run package:smoke
pnpm run smoke:electron
```

## License

Licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE) and [SECURITY.md](SECURITY.md).
