# dsh-codex-stt

> Dictate into DeepSeek Harness with OpenAI Codex — on your ChatGPT/Codex subscription, no API key, no per-minute Platform billing.

[![CI](https://github.com/eagurin/dsh-codex-stt/actions/workflows/ci.yml/badge.svg)](https://github.com/eagurin/dsh-codex-stt/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![DeepSeek Harness](https://img.shields.io/badge/DeepSeek%20Harness-%E2%89%A50.2.2-6f42c1)](https://github.com/deepseek-ai/deepseek-harness)

DeepSeek Harness already ships a microphone in the composer, but it recognizes speech locally with
SenseVoice. This bundle adds a second recognizer to the same **Voice Input** service and points the
service at it, so the button records exactly as before while the audio is transcribed by OpenAI's
Realtime transcription models on your ChatGPT/Codex sign-in.

Nothing has to be exported, uploaded, or pasted by hand: speak, click **Stop**, and the transcript
lands in the draft as editable text.

> Русская версия — [ниже](#русский).

## Contents

- [Why this exists](#why-this-exists)
- [Requirements](#requirements)
- [Install](#install)
- [Use](#use)
- [Configuration](#configuration)
- [How it works](#how-it-works)
- [Quality](#quality)
- [Privacy](#privacy)
- [Limitations](#limitations)
- [Troubleshooting](#troubleshooting)
- [Uninstall](#uninstall)
- [Development](#development)
- [License](#license)

## Why this exists

OpenAI's file transcription endpoint (`POST /v1/audio/transcriptions`) is a **Platform API** feature:
a ChatGPT or Codex subscription is rejected there (`401`), and only a metered API key works. The
subscription *does* cover **Realtime**, where OpenAI transcribes the audio inside the session
(`input_audio_transcription`).

This plugin therefore takes the Codex sign-in already on your machine (`~/.codex/auth.json`,
`auth_mode: chatgpt`), exchanges it for a short-lived Realtime client secret, and streams the
recording there. There is no API key to buy and no per-minute billing: only your subscription's voice
allowance is used.

## Requirements

| Requirement | Details |
|---|---|
| DeepSeek Harness | `>= 0.2.2`, installed and running (tested with `0.2.2-rc.5` on macOS) |
| Voice Input bundle | Shipped with DSH as an optional bundle; this plugin joins its service. The install instructions enable it. |
| Codex sign-in | `~/.codex/auth.json` with `auth_mode: chatgpt`, written by `codex login`, the Codex app, or another Codex client on the same machine |
| Network | `api.openai.com` (Realtime) and `auth.openai.com` (token refresh) |
| Platform | macOS and Linux. Windows is untested. |

Hermes writes its Codex sign-in to `~/.hermes/auth.json`, which this plugin does not read. If only
Hermes is signed in, run `codex login` once so the standard file exists.

## Install

### In the DeepSeek Harness app

1. Open **Plugins** in the sidebar and choose **Add plugin**.
2. Paste `https://github.com/eagurin/dsh-codex-stt` and confirm. The Host reads what the spec names
   before installing, then runs pnpm and enables the bundle.
3. Enable **Voice input** and **Codex speech recognition** if the manager leaves either switched off.
4. **Reload the page** (⌘R / Ctrl+R). The client plugin mounts at page load, so the microphone appears
   only after a reload.

A local clone works the same way: choose a local directory instead of the URL.

### With an AI agent

Paste this into a DeepSeek Harness session that has the `plugin_manager` tool (the Standard or
Creator preset):

```text
Install https://github.com/eagurin/dsh-codex-stt into my DeepSeek Harness profile.
Follow the repository's AGENTS.md, verify the installed rows, then tell me what changed,
how to use the microphone, the limitations, and how to remove it.
```

[AGENTS.md](AGENTS.md) is written for that exact flow: ordered steps, the checks to run, the rules
that must not be broken (never edit the profile by hand), and the report format to answer with.

## Use

1. Click the microphone between the model selector and **Send**.
2. Allow microphone access on first use. The recorder shows an input-level waveform.
3. Speak, then click **Stop**. The transcript is inserted at the caret in the draft.
4. Review and edit it like typed text, then send the message yourself. Nothing is submitted
   automatically.

Provider and language live in **Plugins → Voice input**. The default is Russian (`ru`), which keeps
English product names in Latin script; `auto` lets the model detect the language.

One recording may last up to **10 minutes**; the recorder stops at that cap without a countdown.

## Configuration

These knobs live in the bundle patch ([cordis.patch.yml](cordis.patch.yml)) or in a profile-level
override of the `speech-to-text-codex` row. Changing them means editing YAML and letting DSH
recompose the profile (toggle the bundle in **Plugins**).

| Key | Default | Description |
|---|---|---|
| `model` | `gpt-transcribe` | Transcription model. `gpt-transcribe` is the recorded-audio model and the quality default; `gpt-live-transcribe`, `gpt-realtime-whisper`, `gpt-4o-transcribe`, `gpt-4o-mini-transcribe` are accepted too. |
| `chunkSeconds` | `25` | Fragment length (`5`–`600`). Fragments are cut at the quietest point near the nominal boundary. `600` commits the whole recording at once: most accurate, but much slower. |
| `prompt` | Russian dictation hint | Free-form context about the recording. The built-in default is sent only for `ru` and keeps English product names in Latin script. `prompt: ''` sends none. |
| `keywords` | empty | Optional vocabulary hints (up to 20 words or phrases). Off by default, so recognition stays context-driven. |
| `delay` | empty | `minimal`/`low`/`medium`/`high`/`xhigh`. Only live models accept it; `gpt-transcribe` rejects it, so the field is omitted for that model. |
| `authFile` | `~/.codex/auth.json` | Codex sign-in file. |

The same bundle also configures shipped rows: it disables the local `speech-to-text-sensevoice`
recognizer (no ~1 GB model download is offered) and raises the speech Remote limits to 10 minutes and
24 MiB. Delete those entries from the patch to get the local recognizer and the 2-minute cap back.

## How it works

```mermaid
flowchart LR
  mic[Composer microphone] -->|16 kHz PCM16 WAV| remote[DSH speech Remote]
  remote --> service[speechToText service]
  service --> codex[dsh-codex-stt provider]
  codex -->|client secret| realtime[OpenAI Realtime]
  codex <-->|24 kHz PCM / transcript events| realtime
  codex -->|final text| service
  service --> draft[Editable draft text]
```

1. The browser records, and Voice Input's authenticated Remote validates a canonical 16 kHz mono WAV.
2. The provider resamples it to the 24 kHz stream the Realtime endpoint expects.
3. The stored Codex access token mints an ephemeral Realtime client secret; the subscription token is
   never logged and never leaves the request that uses it.
4. Audio is appended in 0.2 s chunks and committed in fragments that end near a pause.
   `gpt-transcribe` treats earlier fragments as context, so later ones inherit names and terms.
5. Completion events are matched to their own commit by `item_id`, because their arrival order is not
   guaranteed.
6. If the access token is about to expire, the refresh token is exchanged at
   `https://auth.openai.com/oauth/token`. Refresh tokens are single-use, so the renewed pair is
   written back to `~/.codex/auth.json` atomically to keep other Codex clients signed in.

More detail, including the quality measurements and the authentication edge cases, is in
[docs/architecture.md](docs/architecture.md) and [docs/quality.md](docs/quality.md).

## Quality

Defaults were chosen from measurements on the same recordings, not guesses. In short: the
recorded-audio model (`gpt-transcribe`) beat the live model on brand names, the plural `languages`
field replaced the ignored singular `language`, pause-aligned 25 s fragments removed repeated words at
joins, and a one-sentence `prompt` about the recording keeps `OpenAI Codex` in Latin script instead of
transliterating it. `delay: high` did not improve anything, and a keyword list works but costs about
2× latency, so it stays off.

The measured table, method, and caveats are in [docs/quality.md](docs/quality.md).

## Privacy

- Audio is sent to OpenAI's Realtime endpoint (`api.openai.com`) for transcription and nowhere else.
- Audio and transcripts are not stored by this plugin and are not written to the Session until you
  submit the message yourself.
- The plugin reads `~/.codex/auth.json`; it never prints or logs token values. When a token is renewed
  it writes the rotated pair back, because that refresh token is single-use.
- No telemetry, no analytics, no third-party endpoints.
- Disabling the bundle stops all of it; the local SenseVoice recognizer becomes available again.

## Limitations

- **No live captions.** The voice-input service transcribes one complete recording, so text appears
  after **Stop**. A long take shows a single "transcribing" state.
- The 10-minute cap is enforced by the recorder; there is no elapsed-time indicator.
- Recognition quality depends on the microphone, the room, and the model; rare names may still need
  editing, or a `keywords` entry.
- Errors are shown in Russian, because the recorder prints the provider's message verbatim.
- Windows is untested.
- The plugin is a DSH bundle, not a standalone app: it needs DeepSeek Harness's speech service and
  Voice Input UI.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| No microphone after install | The page was not reloaded, or **Voice input** is switched off. Reload, then check **Plugins**. |
| «Вход Codex не найден» | `~/.codex/auth.json` is missing. Run `codex login` and retry. |
| «Вход Codex истёк» | Another client rotated the refresh token. Run `codex login` again. |
| «OpenAI не принял вход Codex» | The sign-in no longer covers Realtime. Sign in again. |
| Microphone permission denied | The page needs HTTPS or loopback plus the OS microphone permission. |
| Plugin row says pending, waiting for `speechToText` | **Voice input** is disabled. Enable it; this bundle's layer applies after it. |

Per-error details and diagnostic commands are in [docs/troubleshooting.md](docs/troubleshooting.md).

## Uninstall

In **Plugins**, remove **Codex speech recognition** and reload the page. Voice Input stays installed
and falls back to the local recognizer, whose row this bundle had switched off. No files under
`~/.codex` are removed, and no OpenAI settings are changed.

## Development

No build step: the package is plain ESM (`index.js`), a YAML patch, locales, and an icon.

```sh
git clone https://github.com/eagurin/dsh-codex-stt.git
cd dsh-codex-stt
node --check index.js
node scripts/check.mjs
```

Install your checkout by adding this directory in **Plugins → Add plugin**, then toggle the bundle
after each edit to reload it. Host plugins reload on a profile recomposition, not on a file save.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the review checklist and commit conventions.

## License

[MIT](LICENSE).

---

## Русский

Диктовка в DeepSeek Harness с распознаванием OpenAI Codex **по подписке ChatGPT/Codex**, без платного
ключа Platform API.

В DSH уже есть микрофон в композере, но распознаёт он локально через SenseVoice. Этот бандл добавляет
в тот же сервис голосового ввода второй распознаватель и делает его выбором по умолчанию: кнопка
записывает как раньше, а расшифровывает OpenAI Realtime моделью `gpt-transcribe`.

**Требования:** DeepSeek Harness `>= 0.2.2`, включённый бандл **Voice Input**, авторизация
`~/.codex/auth.json` (`codex login`), доступ к `api.openai.com`. macOS и Linux; Windows не проверялся.

**Установка.** В приложении: **Plugins → Add plugin**, вставить
`https://github.com/eagurin/dsh-codex-stt`, включить **Voice input** и **Codex speech recognition**,
затем **перезагрузить страницу** — клиентский плагин монтируется при загрузке страницы. Агенту можно
просто дать ссылку и попросить установить: он прочитает [AGENTS.md](AGENTS.md) и выполнит шаги сам.

**Использование.** Микрофон между выбором модели и «Отправить» → разрешить доступ → говорить →
«Стоп». Текст вставляется в черновик как редактируемый и сам не отправляется. Одна запись — до
10 минут.

**Настройки.** `model` (по умолчанию `gpt-transcribe`), `chunkSeconds` (25 с, резы по паузам),
`prompt` (подсказка-контекст, по умолчанию для `ru`), `keywords` (по умолчанию пусто), `delay`
(только для live-моделей).

**Приватность.** Аудио уходит только в OpenAI и никуда больше; плагин ничего не сохраняет и не
логирует токены. Обновлённая пара токенов возвращается в `~/.codex/auth.json`, потому что
refresh-токен одноразовый.

**Ограничения.** Живой расшифровки по словам нет — текст появляется после «Стоп». Ошибки в панели
записи показываются по-русски. Качество зависит от микрофона и модели; редкие имена можно добавить
в `keywords`.

Подробности: [docs/quality.md](docs/quality.md), [docs/architecture.md](docs/architecture.md),
[docs/troubleshooting.md](docs/troubleshooting.md).
