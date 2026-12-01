# Contributing to Mnevie Texting Connector

Thank you for contributing to `mnevie/texting-connector`! All contributions are licensed under the [Apache License, Version 2.0](LICENSE).

## Developer Certificate of Origin (DCO)

Every commit in this repository **must** include a DCO `Signed-off-by` trailer certifying your right to submit the contribution under the [Developer Certificate of Origin v1.1](https://developercertificate.org/):

```bash
git commit -s -m "feat: add macOS messages reader smoke"
```

This adds a line of the form:

```text
Signed-off-by: Your Name <you@example.com>
```

## Architectural & OSS Boundaries

1. **Zero WhatsApp / Baileys code:** `mnevie/texting-connector` is strictly for Apple Messages (`iMessage`/`SMS`/`RCS`). Never add WhatsApp transport libraries or legacy WhatsApp JID formats (`check:boundaries` enforces this).
2. **Zero private Mnevie core imports:** Only public `Apache-2.0` Mnevie SDKs (`@mnevie/ingestion-protocol`, `@mnevie/ingestion-client`, `@mnevie/connector-kit`) are permitted.
3. **Platform isolation:** Direct `process.platform` or `os.platform()` access is forbidden in `src/`; delegate OS-specific behavior to `@mnevie/connector-kit/platform` (enforced by ESLint).
4. **Zero secrets, internal URLs, or PII:** Never commit tokens, `chat.db` fixtures with real conversations, internal cluster addresses, or real user phone numbers/emails/message payloads.

## Local Verification

Before opening a pull request, run:

```bash
pnpm install --frozen-lockfile
pnpm run lint
pnpm run typecheck
pnpm run test
pnpm run package:smoke
pnpm run smoke:electron
```
