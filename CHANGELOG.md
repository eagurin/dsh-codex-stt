# Changelog

All notable changes to this bundle are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [0.4.0] — 2026-12-04

A transient OpenAI failure no longer discards the dictation.

### Added

- **Bounded progressive retry** of the recognition path: up to three attempts, 1 s then 3 s apart,
  each on a fresh session with a freshly minted client secret. The audio is already fully in memory,
  so only the sign-in, secret minting, and WebSocket work repeat; WAV parsing and the silence checks
  stay outside the loop. The backoff is abortable, and cancellation is never retried.
- Explicit error classification at every throw site: transient network/OpenAI failures are retried;
  sign-in, input, cancellation, and unknown errors fail fast on the first attempt; an exhausted retry
  surfaces the last short Russian message verbatim.

### Fixed

- A session that closed before every committed fragment had its transcript could return a partial
  (or empty) text as success. An incomplete close is now a retryable failure, and success still
  requires every committed fragment to have its transcript.
- An upload whose send queue never drains (a half-open connection) could wait forever without
  reaching the retry loop; a bounded no-drain stall now fails retryably.
- A transport failure while refreshing the token is no longer retried: the refresh token is
  single-use, the response may have been lost after it was consumed, and a replay could revoke the
  whole grant. `codex login` is the recovery.
- Realtime `error` events keep the server classification: `server_error` and rate-limit errors are
  retried on a fresh session, `invalid_request_error` (for example a wrong `model`) fails fast.
- A `400` while minting the client secret now points at the `model` setting instead of "repeat later".

### Changed

- CI runs the test runner on explicit test files: Node 22.23 on the hosted runners no longer resolves
  a bare `test/` directory argument. One test keeps the event loop alive while awaiting an unref'd
  `AbortSignal.timeout`, which the changed runner image exposed.

## [0.3.0] — 2026-11-25

Hardening release after five independent reviews: code, security, DSH contract, clean-room install,
and documentation — plus a live end-to-end transcription test through the real Codex path.

### Fixed — a dictation can no longer be silently truncated

- A fragment whose transcription **failed** is reported as an error instead of vanishing from the
  transcript (`conversation.item.input_audio_transcription.failed` was swallowed).
- An `error` event after the first fragment is always an error; before, the already-transcribed part
  was returned as success and the rest of the recording was dropped.
- A `completed` event with an empty transcript now settles the fragment, so a long think-pause does
  not cost the 20 s stall timeout and then return nothing.
- The stall timeout rejects with a clear message instead of returning a partial transcript; it also
  scales with `chunkSeconds`, so a `chunkSeconds: 600` take is no longer cut at 20 s.
- A mid-stream close with fragments still pending is an error, not a partial success.
- A completion that arrives before its `committed` event is accepted; the transcript order comes from
  the `previous_item_id` chain, so reordered events cannot reorder words.
- Digital silence returns an empty transcript without opening a session, and a zero-frame WAV is an
  error rather than a silent success.

### Fixed — credentials

- **A concurrent rotation is no longer overwritten.** The file is re-read before writing and the pair
  is written only while it still holds the refresh token that was presented; otherwise the newer pair
  is adopted. `docs/architecture.md` claimed this behaviour before it existed — the code now matches.
- At most one refresh per minute: a systematically rejected token can no longer rotate the user's
  sign-in on every dictation.
- A shared refresh no longer fails other dictations when one caller cancels, and it is no longer
  bound to the first caller's abort signal.
- The sign-in file must be a regular file, owned by the user, with no group/world permission; the
  error tells the user to run `chmod 600`. A failed write removes its temporary credential file.
- An access token that is not a single safe header value is rejected before it can be echoed by the
  HTTP client into a visible error.
- Network failures, a non-JSON refresh response and a failed write now produce short Russian
  sentences instead of `fetch failed` / `EACCES` / a raw `SyntaxError`.

### Added

- `Config` schema (Schemastery) for the row: a typo or an out-of-range `chunkSeconds` fails at
  activation instead of silently falling back.
- 61 unit tests and a CI job that runs them; CI actions pinned by commit SHA.
- `docs/DETAIL.md` + `docs/preview.svg` single-image detail page, a `zh` locale, and `engines.node`.
- `scripts/` is now packed, so `npm pack` includes the checks and the transcription harness.

### Changed

- **Install order is documented and required:** Voice Input must be enabled *before* this bundle,
  because its three overrides target rows Voice Input creates. The previous instructions installed
  this bundle first, which silently skipped every override and left SenseVoice selected with the
  2-minute cap. The self-heal cannot repair that case, and the docs no longer claim it can.
- `engines.dsh` is bounded (`>=0.2.2-0 <0.3.0`): the experimental `speechToText` API is not promised
  across minor versions.
- Install instructions pin the tag; the update path is remove-then-install, because the profile keeps
  the spec rather than the installed commit.
- `gpt-realtime-whisper` uses the singular `language` field like the other Whisper-family models;
  `delay` is forwarded only to the live transcription models.
- Sending is throttled on the socket queue instead of a fixed 5 ms sleep, and the WebSocket URL states
  `?intent=transcription`.
- `scripts/transcribe.mjs`: flags may appear anywhere, a missing or unreadable file is one Russian
  sentence instead of a stack trace, Ctrl+C cancels, the output shows the file name only, and the
  process no longer lingers ~2 s on a keep-alive socket.
- Documentation now matches the code: the append size is 1 s (48 000 bytes), the toolbar wraps error
  messages rather than showing them verbatim, the quality page says what its synthetic sample does
  and does not establish, and the troubleshooting table covers every plugin error.

### Verified live

Through `scripts/transcribe.mjs` on the real Codex sign-in: 6/6 clips transcribed correctly —
Russian and English, 24 kHz native, 44.1 kHz stereo downmix, and a 36.4 s take crossing the chunk
boundary with no lost or duplicated words at the seam. Latency 2.6–4.4 s for ~5 s clips. No files are
written by the script; the sign-in file was untouched (its access token was not near expiry).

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
