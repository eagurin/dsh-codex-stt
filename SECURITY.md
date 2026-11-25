# Security policy

## Supported versions

The latest release is supported. This is a small plugin that tracks the current DeepSeek Harness
speech service; older versions are best-effort.

## Reporting a vulnerability

Please use GitHub's private vulnerability reporting on this repository
(**Security → Report a vulnerability**), not a public issue. Include the DSH version, the affected
version of this bundle, and a minimal reproduction. You will get an acknowledgement within a few days.

Do not include access tokens, refresh tokens, or the contents of `~/.codex/auth.json` in a report.
They are live credentials.

## What this plugin touches

| Resource | Access |
|---|---|
| `~/.codex/auth.json` | Read for the access/refresh token; after a refresh, the rotated pair is written back atomically with `0600` and the rest of the file preserved |
| `api.openai.com`, `auth.openai.com` | Network calls for Realtime transcription and token refresh; the only outbound endpoints |
| Recording audio | In memory only, streamed to OpenAI, never stored or logged |
| DSH profile | Nothing directly; the Loader records the bundle selection, and the speech service persists the recognizer choice when it repairs a dead selection |

The plugin prints no token values and has no telemetry. If you find code that violates this, report it
as a vulnerability.

## Threat model notes

- **Refresh token rotation.** Refresh tokens are single-use. The write-back exists to keep the user's
  other Codex clients signed in; a failure to write leaves a rotated token only in memory, and the next
  sign-in repairs the file.
- **Local code execution.** A DSH bundle runs in-process with the Host's permissions. Only install
  bundles you trust, and prefer a pinned commit for anything you did not review.
- **Third-party sign-in.** This plugin relies on the Codex OAuth session the user already established.
  It does not implement a login flow and cannot grant access the user does not already have.
