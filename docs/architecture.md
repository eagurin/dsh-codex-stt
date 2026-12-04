# Architecture

This bundle contributes one piece to a speech pipeline that DeepSeek Harness already owns. Knowing
which piece belongs to whom makes the failure modes obvious.

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser (Voice Input UI)
    participant W as DSH Web server / Remote
    participant S as speechToText service
    participant P as dsh-codex-stt provider
    participant O as OpenAI Realtime

    B->>B: MediaRecorder + Web Audio → 16 kHz mono PCM16 WAV
    B->>W: speech.transcribe(audioBase64, providerId, language)
    W->>W: validateWave (16 kHz, mono, PCM16, ≤ 600 s)
    W->>S: resolve() → provider pinned by id
    S->>P: transcribe(audio, language, signal)
    P->>P: parse WAV, downmix, resample to 24 kHz PCM16
    P->>O: POST /v1/realtime/client_secrets (Codex access token)
    O-->>P: ephemeral client secret
    P->>O: WS wss://api.openai.com/v1/realtime
    P->>O: session.update (transcription, model, languages, prompt)
    P->>O: input_audio_buffer.append × N, commit per fragment
    O-->>P: transcription.completed per item_id
    P->>P: join transcripts in commit order
    P-->>S: text, audioSeconds, inferenceSeconds
    S-->>W: Transcript
    W-->>B: text
    B->>B: insert at caret (editable, not sent)
```

## Components

| Piece | Owner | What it does here |
|---|---|---|
| Microphone button, recorder, toolbar, device picker | `@deepseek-ai/dsh-experimental-client-ui-voice-input` | Records, converts to canonical WAV, inserts the transcript |
| `speech.transcribe` Remote | `@deepseek-ai/dsh-experimental-api-speech-to-text` | Authenticates the browser, validates the WAV and the limits, calls the service |
| `speechToText` registry | `@deepseek-ai/dsh-experimental-speech-to-text` | Holds providers, resolves the selection, validates the language, owns cancellation |
| `codex-realtime` provider | this bundle | Authenticates to OpenAI, streams audio, returns text |
| Profile patch | this bundle's `cordis.patch.yml` | Makes the provider the default, disables SenseVoice, raises the limits |

The plugin never touches the draft, the Session, or the Agent loop: it is a recognizer, and the text
becomes a message only when the user submits it.

## Why Realtime instead of file transcription

`POST /v1/audio/transcriptions` is a Platform API feature: a ChatGPT/Codex subscription is rejected
there with `401` and only a metered API key works. The subscription covers Realtime, where the audio
is transcribed inside the session (`audio.input.transcription`). The plugin therefore uses the
subscription sign-in it finds on the host and never needs an API key.

## Authentication

1. Read `~/.codex/auth.json` (`auth_mode: chatgpt`, `tokens.access_token`, `tokens.refresh_token`).
   The file is written by `codex login`, the Codex app, or another Codex client.
2. Check the access token's `exp` claim. If it expires within two minutes, refresh it first.
3. `POST https://api.openai.com/v1/realtime/client_secrets` with
   `Authorization: Bearer <access token>` and a transcription session body. The response carries
   `value`, a short-lived Realtime client secret.
4. Connect `wss://api.openai.com/v1/realtime?intent=transcription` and authenticate with the browser-style
   subprotocol
   `openai-insecure-api-key.<secret>`. The Node WebSocket client used by DSH cannot set an
   `Authorization` header on the handshake, and this subprotocol is the supported alternative.
5. A `401` while minting is retried once after a forced refresh: a token can be revoked before its claim
   expires when the user signs in elsewhere. At most one refresh is attempted per minute, so a
   systematically rejected token cannot rotate the user's sign-in on every dictation.

Refresh tokens are single-use and rotate. A second presentation revokes the grant, which would also
sign other Codex clients out. The plugin therefore:

- keeps one in-flight refresh promise, so concurrent transcriptions share one request — and a caller
  that cancels only cancels its own wait, not the shared rotation;
- re-reads the file immediately before writing and only writes while it still holds the refresh token
  that was presented; a pair rotated in the meantime by the Codex CLI is adopted instead of replayed;
- writes the rotated pair atomically (`0600`, temp file + rename) with the user's other fields
  preserved, and removes the temp file when the rename fails.

A failed refresh surfaces as «Вход Codex истёк. Выполните codex login и повторите.» and the user signs
in again. A transport failure while refreshing is fatal and is never replayed: the request may have
reached OpenAI and the single-use refresh token may already be consumed, so a retry could revoke the
whole grant. `codex login` is the fix.

## Audio path

| Step | Detail |
|---|---|
| Source | Browser `MediaRecorder` + Web Audio, converted to 16 kHz mono PCM16 WAV |
| Resampling | Linear interpolation to 24 kHz. The endpoint accepts only 24 kHz PCM for this path; the browser's rate is fixed by the Remote's validation |
| Appends | 48 000-byte PCM chunks (1 s) of base64 audio, throttled on `socket.bufferedAmount` (~256 KiB) instead of a fixed delay |
| Fragments | `chunkSeconds` (25 s) by default, and each boundary moves to the quietest 20 ms window in the last 30% of the fragment — a cut inside a word makes both neighbouring transcripts repeat it |
| Commits | One `input_audio_buffer.commit` per fragment, pipelined: the next fragment is sent while the previous transcript is still being produced |
| Matching | `conversation.item.input_audio_transcription.completed` events are matched to the `item_id` reported by `input_audio_buffer.committed`; completion order is not guaranteed |
| Timeout | `max(45 s, audioSeconds × 1.5 + 45 s, chunkSeconds × 2 + 15 s)`; a stall with no new events (at least 20 s) is an **error**, never a truncated success |

`gpt-transcribe` uses earlier transcribed turns as context, so a multi-fragment take keeps its names
and terms. A whole-recording commit (`chunkSeconds: 600`) is the most accurate option but takes much
longer: quality and latency are the explicit trade-off here (see [quality.md](quality.md)).

## Retry policy

WAV parsing, downmixing, and the silence checks run once; they cannot change between attempts. The
recognition path — sign-in, client secret, WebSocket session — runs at most three times, with 1000 ms
and then 3000 ms between attempts:

1. read `~/.codex/auth.json` and renew the access token if it is about to expire;
2. mint a fresh short-lived Realtime client secret;
3. open the WebSocket, send the audio, and wait for every committed fragment.

Every attempt re-reads the sign-in file and mints a new client secret; a failed session is never
reused. `REFRESH_COOLDOWN_MS` limits rotation driven by a systematically rejected access token (the
mint-`401` path), so it cannot rotate the grant on every attempt; it does not gate a proactive
refresh before an expiring token.

| Class | Examples | Behaviour |
|---|---|---|
| Retryable | Socket error or a close before every sent commit settled, handshake timeout, stall / no-progress timeout, upload backpressure with no drain progress, failed fragment, a session `error` event classified `server_error` or rate-limited, `429`/`5xx` or a missing secret while minting | Retried while attempts remain; when they run out, the last error is rethrown unchanged |
| Fatal | Missing, corrupt, or expired sign-in; a rejected access token; a transport failure while refreshing the token (a lost response may mean the single-use token was already consumed); a session `error` event classified `invalid_request_error` or with an unknown type; a `400` while minting; an unusable input WAV | Rethrown immediately on the first attempt |
| Cancellation | `signal` aborted before or during an attempt, including during a backoff wait | Rethrown immediately; never retried |

Unknown errors are fatal (the conservative default). The final error is the last attempt's error
object, so the toolbar keeps the short Russian sentence verbatim. A failed attempt never returns a
partial transcript: success requires every committed fragment to have its transcript. The worst case
is bounded: a retried long recording can take a few times the single-attempt budget before the error
appears; the Host's abort always wins.

The delays and attempt count are module constants (`RETRY_ATTEMPTS`, `RETRY_BACKOFF_MS`), not user
configuration; tests override them through `internals.retryPolicy`.

## Selection and self-heal

Bundle patches apply in profile selection order, and enabling a bundle appends it at the end. If
Voice Input is enabled *after* this bundle, its `defaultProvider: sensevoice-local` wins, but this
bundle has disabled the SenseVoice row — the selection would name a provider that no longer exists.

One tick after activation the plugin therefore checks the selection. It repairs only an empty selection
or one that names the shipped `sensevoice-local` recognizer this patch disables, because a registry read
during `apply` is half-built and any other dead id belongs to another plugin. A working selection is
never overridden; the repair goes through the speech service's own `configure()`, which persists in the
profile, and it is cancelled if the bundle is disposed first.

## Limits

The Remote enforces `maxAudioBytes` and `maxDurationSeconds` before decoding. This bundle raises them
from 2 minutes / 4 MiB to 10 minutes / 24 MiB in `cordis.patch.yml`. The browser recorder uses the
advertised `maxDurationSeconds` as its own cap.

## What the plugin writes

| Location | Why |
|---|---|
| `~/.codex/auth.json` | Rotated token pair after a refresh, atomically; nothing else in the file changes |
| DSH profile | Nothing directly: the Loader writes the bundle selection, and `configure()` writes the speech selection |

Audio, transcripts, and tokens are never logged, never cached, and never written to the Session by
this plugin.

## Error text

The Voice Input toolbar renders the provider's error message verbatim in a single-line, ellipsized
row, so the plugin throws short Russian sentences whose first words are actionable
(`Вход Codex не найден…`, `Вход Codex истёк…`, `Нет соединения с OpenAI…`). Long English sentences with
file paths would be clipped before the part the user needs. The only exception is a platform error the
plugin cannot attribute, such as `EACCES` while reading the sign-in file; that surfaces as
`Не удалось прочитать вход Codex. Выполните codex login.`
