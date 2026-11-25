# Quality notes

The defaults in this bundle were chosen from a small experiment, not from a product benchmark. This
page records the method, the numbers, and the trade-offs so the next person can challenge them — and
names what the experiment does **not** establish. The recordings, the audio files, and the measuring
harness are not committed; the numbers below come from the author's macOS machine with one synthetic
voice.

## Method

- Host: macOS, the same machine as day-to-day use; DeepSeek Harness `0.2.2-rc.5`; ChatGPT/Codex
  subscription sign-in in `~/.codex/auth.json`.
- Audio: generated with the macOS `say` voice `Milena` (ru_RU), converted to 16 kHz mono PCM16 WAV —
  the exact format the Voice Input Remote produces — and fed through the plugin's own provider code.
- Recordings:
  - **short** — 2.7 s, one sentence;
  - **terms** — 11.6 s, one sentence with `DeepSeek`, `OpenAI Codex`, `GitHub`, `Kubernetes`,
    `TypeScript`, `PostgreSQL`;
  - **long** — 46 s, several sentences with a tail marker (“синий апельсин”) to detect truncation;
  - **dictation** — 60 s, a realistic Russian technical dictation with a tail marker.
- Every run reported wall time and the transcript; term recall and the tail marker were checked by
  hand (no harness is committed).
- Synthetic speech is convenient but not representative: OpenAI itself warns against tuning from
  synthetic audio alone. Treat the table as *relative* evidence between configurations, and re-test
  with your own microphone and voice.

## What moved the needle (terms file, 11.6 s)

| Configuration | Transcript of the key fragment | Wall |
|---|---|---|
| `gpt-live-transcribe` + `language: "ru"` | “deepseek Horny … openai кодекс” | 5.7 s |
| `gpt-live-transcribe` + `languages: ["ru"]` | “DeepSeek Hornis … OpenAI Codex” | 5.3 s |
| `gpt-live-transcribe` + `languages: ["ru","en"]` | “deepseek Horniss … openai кодекс” | 5.6 s |
| `gpt-live-transcribe` + `delay: "high"` | “DeepSeek Hornisse … openai кодекс” | 5.1 s |
| `gpt-4o-transcribe` + `language: "ru"` | “DeepSix Hornis … OpenAI Codex” | 3.0 s |
| `gpt-transcribe` + `languages: ["ru"]` | “DeepSeek Hornet … OpenAI Codex” | 2.8 s |
| `gpt-transcribe` + `prompt` describing the dictation | “DeepSeek Harness … OpenAI Codex” | 5.5 s |
| `gpt-transcribe` + `keywords` (`DeepSeek Harness`, …) | “DeepSeek Harness … OpenAI Codex” | 9.5 s |
| `gpt-transcribe` + `noise_reduction: near_field` | “DeepSeek Hornis … OpenAI Codex” | 3.7 s |

Conclusions:

- **The plural `languages` field mattered in this test.** With the singular field the language was
  left to detection and English product names were transliterated (`openai кодекс`). The plugin sends
  `languages` for the transcription models and `language` only for the older
  `gpt-4o-*`/`whisper`/`gpt-realtime-whisper` ones. This is an observation from our runs, not a
  quoted OpenAI statement.
- **`delay` is not the accuracy knob it sounds like.** Higher values are meant for the *live* models;
  here they changed nothing measurable, and `gpt-transcribe` rejected the field in our runs. The plugin
  forwards `delay` only to the live transcription models.
- **`gpt-transcribe` is the default here, not the winner by a margin.** On our table it returned the
  complete tail marker where the live model also got the product names right; both still mangled
  “Harness” until the prompt supplied context. The sample does not establish a general name-accuracy
  advantage.
- **`prompt` fixes Latin-script names at a fraction of the cost of `keywords`.** A one-sentence
  description of the recording (“Диктовка разработчика на русском с английскими терминами…”) was
  enough; a keyword list worked too but took 9.5 s instead of 5.5 s.
- **Noise reduction did not help** clean microphone audio in a one-off experiment; the plugin has no
  such option and never sends the field.

`Harness` remained “Hornet/Hornis” without an explicit hint in the prompt or keywords. That is the
`say` voice's pronunciation, not a general limitation; when the prompt named the context it came out
as “DeepSeek Harness”.

## Long recordings (46 s, tail marker)

| Configuration | Result | Wall |
|---|---|---|
| `gpt-live-transcribe`, one commit | **truncated**: the tail marker was lost | 13.6 s |
| `gpt-live-transcribe`, 12 s fragments | complete, but repeated words at joins | 11.7 s |
| `gpt-transcribe`, one commit | complete and clean | 23.8 s |
| `gpt-transcribe`, hard 25 s cuts | complete, one artifact at the cut (“в модуле. Модуль авторизации”) | 4.2 s |
| `gpt-transcribe`, 25 s cuts aligned to pauses (the plugin) | complete and clean | 3.2–4.3 s |

Two decisions follow:

- **Fragment at 25 s and cut at pauses.** A single commit is the most accurate but scales worse than
  real time; hard cuts leave duplicated half-words. Pause-aligned fragments keep the speed and remove
  the artifacts.
- **Do not send one giant commit by default.** The live model truncates it, and the recorded-audio
  model is slow on it. `chunkSeconds: 600` remains available for a user who prefers accuracy over
  latency.

## Latency expectations

| Recording | Wall time (typical) |
|---|---|
| 2–3 s | 3–4 s |
| 10–15 s | 3–6 s |
| 45–60 s | 4–20 s |
| 2 min | tens of seconds |
| 10 min (cap) | minutes |

Latency varies with OpenAI's load; the numbers above come from the same day and the same network.
Text appears after **Stop**, not while speaking — the Voice Input service transcribes complete
recordings only.

## Reproducing a measurement

`scripts/transcribe.mjs` runs the plugin's provider code against any WAV file without DSH:

```sh
node scripts/transcribe.mjs path/to/16k-mono.wav ru
```

It prints the transcript, the audio duration, and the wall time. The file must be 16 kHz mono PCM16
(what the browser recorder produces); convert anything else with `ffmpeg -ar 16000 -ac 1`.

The script needs the same `~/.codex/auth.json` sign-in, sends the audio to OpenAI, and writes nothing.

## Changing the defaults

Edit [cordis.patch.yml](../cordis.patch.yml) and toggle the bundle in **Plugins**, or override the
`speech-to-text-codex` row in the profile patch. Useful experiments:

- `model: gpt-live-transcribe` with `delay: high` — lowest latency, lower accuracy on names;
- `chunkSeconds: 600` — one commit, maximum accuracy, slowest;
- `prompt: '<your sentence>'` — context, including project-specific vocabulary, without a word list;
- `keywords: [<term>, ...]` — explicit hints when a name keeps failing, at roughly 2× latency.
