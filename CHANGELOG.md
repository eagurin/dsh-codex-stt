# Changelog

All notable changes to this bundle are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [0.2.0] — 2026-11-25

Quality release. Configuration and behaviour changed; the microphone button, the
installation flow, and the sign-in requirements are the same.

### Changed

- **Default model is now `gpt-transcribe`** (recorded-audio model) instead of
  `gpt-live-transcribe`. On the same audio it handled product names better and did not truncate a long
  commit; see `docs/quality.md`.
- **Language is sent as the plural `languages` field** for the transcription models. The singular
  `language` is ignored by `gpt-live-transcribe`, so language hints previously had no effect and
  English product names were transliterated.
- **Fragments default to 25 s and end at the quietest point** near the nominal boundary, which removes
  repeated words at joins.
- **Default language is `ru`**, and a one-sentence context hint (`prompt`) is sent for Russian
  dictation so product names stay in Latin script.
- Recording limit raised to 10 minutes / 24 MiB (was 2 minutes / 4 MiB).
- Error messages are short Russian sentences, because the Voice Input toolbar renders them verbatim
  in a single ellipsized row.

### Added

- `keywords` configuration (empty by default) for rare names, at roughly 2× latency.
- `delay` configuration for live models; it is omitted for `gpt-transcribe`, which rejects it.
- Automatic repair of a dead provider selection when bundle layers reorder.
- Repository files: README, AGENTS.md for agent-driven installation, architecture, quality, and
  troubleshooting documents, CI, and dependency-free checks.

### Fixed

- A WebSocket that closed before the handshake finished could previously wait for the timeout instead
  of failing fast; close and error events are now observed from the start.
- An empty transcript caused by a closed connection now raises a clear error instead of inserting
  nothing silently.

## [0.1.0] — 2026-11-25

### Added

- Initial bundle: `codex-realtime` speech provider for the shipped Voice Input bundle, minting a
  Realtime client secret from `~/.codex/auth.json`, streaming 24 kHz PCM, and returning the transcript.
- Token refresh with atomic write-back of the rotated pair.
- Profile patch: selects the provider, disables the local SenseVoice recognizer, raises recording
  limits.
- English and Russian locale metadata and an original icon.
