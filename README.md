# dsh-codex-stt

**OpenAI Codex speech recognition for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).**
Dictate into the composer on a ChatGPT/Codex subscription: the Voice Input microphone records as
before, and this bundle supplies a recognizer that transcribes through OpenAI Realtime — no Platform
API key, no model download.

![DeepSeek Harness: 0.2.2-0+](https://img.shields.io/badge/DeepSeek%20Harness-0.2.2--0%2B-6f42c1)
![License: MIT](https://img.shields.io/badge/License-MIT-blue)

## Requirements

| Requirement | Details |
|---|---|
| DeepSeek Harness | `>= 0.2.2-0` (the `-0` admits the 0.2.2 pre-releases; tested with `0.2.2-rc.5` on macOS) |
| Voice Input bundle | Shipped with DSH as an optional bundle. **Enable it before installing this one** — see [Install](#install). |
| Codex sign-in | `~/.codex/auth.json` with `auth_mode: chatgpt`, written by `codex login` (`npm i -g @openai/codex`), the Codex app, or another Codex client on the same machine. An API-key sign-in (`codex login --with-api-key`) is rejected. |
| Network | `api.openai.com` (Realtime) and `auth.openai.com` (token refresh) |
| Node | 22 or newer for `scripts/transcribe.mjs` and the plugin runtime (global `WebSocket`) |
| Platform | macOS and Linux. Windows is untested. |

Hermes keeps its own credential store in `~/.hermes/auth.json`; this plugin does not read it. If only
Hermes is signed in, run `codex login` once so the standard file exists.

## Install

Bundle layers apply **in the order they are selected**, and enabling a bundle appends it at the end.
This bundle overrides rows that the Voice Input bundle creates, so **Voice Input must come first**:

1. Open **Plugins** in the sidebar and enable **Voice input** if it is switched off.
2. Choose **Add plugin**, paste
   `git+https://github.com/eagurin/dsh-codex-stt.git#v0.4.0`, and confirm. Pin the tag: the plugin
   reads and rewrites a live ChatGPT credential, so a moving branch is not acceptable.
3. Choose **Enable now** if the manager asks; a git-URL install does not switch the bundle on by
   itself.
4. **Reload the page** (⌘R / Ctrl+R). The client plugin mounts at page load, so the microphone
   appears only after the client bundle is loaded.

If you added this bundle *before* Voice Input, its three overrides are skipped — the DSH log shows
`patch: entry "speech-to-text" not found` and the recorder keeps SenseVoice with the 2-minute cap.
Fix it by switching **Codex speech recognition** off and on again now that Voice Input is enabled.

A local checkout works the same way: paste its **absolute** path into the same field (relative paths
and `~` are refused).

> The plugin row is inserted either way. If Voice Input is missing, the row stays `pending (waiting
> for service: speechToText)` and does nothing.

### With an AI agent

Paste this into a DeepSeek Harness session that has the `plugin_manager` tool:

```text
Install git+https://github.com/eagurin/dsh-codex-stt.git#v0.4.0 into my DeepSeek Harness profile.
Enable the Voice Input bundle first, then this one. Follow the repository's AGENTS.md, verify the
installed rows, then tell me what changed, how to use the microphone, the limitations, and how to
remove it.
```

## Use

1. Click the microphone between the model selector and **Send**.
2. Allow microphone access on first use. The recorder shows an input-level waveform.
3. Speak, then click **Stop and transcribe**. The transcript is inserted at the caret in the draft.
4. Review and edit it like typed text, then send the message yourself. Nothing is submitted
   automatically.

The recognizer and language live in **Plugins → Voice input**, as **Recognition service**
(**OpenAI Codex (Realtime)**) and **Recognition language** (`ru` by default when this bundle's layer
applied; `auto` lets the model detect it). The same page has an **Input device** picker that previews
the live level — the quickest way to check a microphone without recording.

One recording may last up to **10 minutes**; the recorder stops at that cap without a countdown.

## Configuration

Knobs live in the bundle patch ([cordis.patch.yml](cordis.patch.yml)) or in a profile-level override
of the `speech-to-text-codex` row. Changing them means editing YAML and letting DSH recompose the
profile (toggle the bundle in **Plugins**).

| Key | Default | Description |
|---|---|---|
| `model` | `gpt-transcribe` | Transcription model. `gpt-transcribe` is the recorded-audio default; `gpt-live-transcribe` is faster and works too. `gpt-4o-transcribe`, `gpt-4o-mini-transcribe` and `whisper-1` are accepted with the older request fields. |
| `chunkSeconds` | `25` | Nominal fragment length (`5`–`600`). Each fragment ends at the quietest point near the boundary; with 25 s the actual fragment is about 17.5 s. `600` sends the recording as one fragment — only a 46 s sample was measured, long single commits are slow, so keep the default for long takes. |
| `prompt` | Russian dictation hint | Free-form context about the recording. The default is sent only for `ru` and fixed the one word the synthetic test voice derailed. `prompt: ''` sends none. |
| `keywords` | empty | Optional vocabulary hints (up to 20). Off by default; in the synthetic test they roughly doubled latency. |
| `delay` | empty | `minimal`/`low`/`medium`/`high`/`xhigh`. Only forwarded to `gpt-live-transcribe`/`gpt-realtime-whisper`; other models reject the field. |
| `authFile` | `~/.codex/auth.json` | Codex sign-in file. It must end in `auth.json`: this path is also where a refreshed token pair is written. |

The bundle also configures shipped rows: it disables the local `speech-to-text-sensevoice`
recognizer (no ~1 GB model download) and raises the speech Remote limits to 10 minutes and 24 MiB.
To change that, override those rows in the profile's own `cordis.patch.yml` (`- id:
speech-to-text-sensevoice` with `disabled: false`, and your own `api-speech-to-text` limits), then
toggle the bundle.

## How it works

```
Voice Input UI  ──speech.transcribe──▶  speech Remote  ──▶  speechToText service
                                                                   │
                                                    codex-realtime provider (this bundle)
                                                                   │  auth.json → client secret
                                                                   ▼
                                              wss://api.openai.com/v1/realtime?intent=transcription
```

The recording arrives as 16 kHz mono PCM16 WAV. The provider downmixes and resamples it to 24 kHz,
opens a Realtime transcription session with the Codex access token, appends the audio in one-second
chunks, commits it in fragments cut near pauses, and joins the fragment transcripts in audio order.
The access token is exchanged for a short-lived Realtime client secret; the refresh token stays in
`~/.codex/auth.json`. See [docs/architecture.md](docs/architecture.md) for the details.

Recognition retries itself when the failure is transient: a dropped WebSocket (or one that closes
before every fragment is transcribed), a stalled session, a queue that never drains, a failed
fragment, a handshake or progress timeout, a `429`/`5xx` from the client-secret endpoint, or a
session `error` event classified `server_error` or rate-limited. One dictation gets up to **3
attempts**, 1 s and then 3 s apart, and every attempt opens a fresh session with a freshly minted
client secret. Auth, input, cancellation, and permanent request errors (`invalid_request_error`, for
example a wrong `model`) are not retried, and a failed dictation never returns a partial transcript —
the last short Russian error is shown unchanged. A transport failure while refreshing the sign-in is
also not retried: the single-use refresh token may already be consumed, so run `codex login`.

## Quality

The defaults come from a small **synthetic** set (macOS `say`, one voice), not a product benchmark,
and the recordings are not committed. What it showed:

- the plural `languages` field was what kept `OpenAI Codex` in Latin script;
- the `prompt` fixed the one word the synthetic voice derailed (`Harness`);
- `gpt-transcribe` returned the complete tail marker on a 46 s sample but was slower than the live
  model; the sample does not establish a general name-accuracy win;
- `delay` changed nothing measurable, and a keyword list roughly doubled latency.

Numbers and method: [docs/quality.md](docs/quality.md). Treat them as expectations, not guarantees.

## Privacy

Audio goes only to OpenAI (`api.openai.com`), over the Realtime WebSocket. No audio or transcript is
stored on disk, added to the session, or logged by this plugin. The only local write is the renewed
Codex token pair, written back to `~/.codex/auth.json` when the sign-in is about to expire — and only
if the file still holds the refresh token that was presented.

This path borrows the Codex client's ChatGPT sign-in outside the Codex CLI. It is not a documented
public API and may stop working (or be rate-limited) if OpenAI changes it; the plugin then reports a
clear error instead of silently degrading. There is no API-key mode today.

## Limitations

- Needs the ChatGPT/Codex sign-in; there is no Platform API key path.
- One recording maxes out at 10 minutes / 24 MiB, and a single fragment is transcribed more slowly
  than several small ones.
- `chunkSeconds` above ~60 s was not tested; the default is the measured-safe choice.
- Windows is untested.
- The transcript is inserted, never sent: you always review it.
- A silent recording returns an empty transcript (no error) after the client short-circuits it.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Row is `pending (waiting for service: speechToText)` | Voice Input is disabled | Enable **Voice input**, then toggle this bundle off and on |
| Mic records, but the transcript never appears and the log has `patch: entry "speech-to-text" not found` | This bundle was installed before Voice Input | Toggle **Codex speech recognition** off and on |
| «Вход Codex не найден…» | `~/.codex/auth.json` is missing | `codex login` |
| «Вход Codex не выполнен…» | The file exists but has no access token (often an API-key sign-in) | `codex login` with a ChatGPT sign-in |
| «Вход Codex просрочен…» | The stored grant expired | `codex login` |
| «Обновление входа Codex не вернуло токен…» | The refresh response was malformed | `codex login` |
| «Нет соединения с OpenAI…» | Network or proxy blocks `api.openai.com`/`auth.openai.com` | Check access; a session or mint failure is retried automatically, but a failure while refreshing the sign-in is not (the single-use token may be consumed), so run `codex login` |
| «Файл входа Codex доступен другим пользователям…» | `auth.json` is group/world-readable | `chmod 600 ~/.codex/auth.json` |
| `Speech recognition failed: fetch failed` | A transport failure the plugin could not attribute to a known endpoint | Check the network; if it happens while the Codex sign-in is being refreshed, run `codex login` |

More: [docs/troubleshooting.md](docs/troubleshooting.md).

## Uninstall

Remove **Codex speech recognition** in **Plugins** and reload the page. Voice Input stays installed
and its SenseVoice row is enabled again. If the speech selection still points at `codex-realtime`
(because it was chosen in **Plugins → Voice input**), choose **SenseVoice** once — the plugin is gone
and cannot repair the selection. Nothing under `~/.codex` is deleted.

## Development

```bash
git clone --branch v0.4.0 --depth 1 https://github.com/eagurin/dsh-codex-stt.git
cd dsh-codex-stt

node --check index.js && node scripts/check.mjs   # gates
node --test test/                                 # unit tests
npm install --no-save --no-package-lock @deepseek-ai/schemastery@3.19.0   # Config-schema tests

# Transcribe a real recording through the same code path, without DSH.
# Accepts any PCM16 WAV at 8 kHz or above; 24-bit and float are rejected.
node scripts/transcribe.mjs recording.wav ru
```

`scripts/transcribe.mjs` prints a JSON result, including the transcript — only share it if the
recording is synthetic. Like the plugin, it can refresh the Codex sign-in file.

## License

MIT — see [LICENSE](LICENSE).

---

## Русский

**Распознавание речи OpenAI Codex для DeepSeek Harness**: диктовка в композер по подписке
ChatGPT/Codex, без ключа Platform API и без скачивания модели.

**Установка.** Слои патчей применяются в порядке выбора бандлов, поэтому сначала включите
**Голосовой ввод** в разделе **Плагины**, и только потом добавьте этот бандл: **Плагины →
Добавить плагин**, вставьте `git+https://github.com/eagurin/dsh-codex-stt.git#v0.4.0` и включите
**Распознавание речи Codex**. После включения перезагрузите страницу (⌘R / Ctrl+R). Если этот бандл
поставлен раньше «Голосового ввода», его переопределения пропускаются — выключите и снова включите
**Распознавание речи Codex** уже после включения «Голосового ввода».

**Использование.** Микрофон между выбором модели и «Отправить» → говорите → **Остановить и
распознать**. Текст вставляется в черновик, его можно править; отправляете сами. Распознаватель и
язык — в **Плагины → Голосовой ввод**; по умолчанию русский. Одна запись — до 10 минут.

**Повторы.** При временном сбое OpenAI (обрыв соединения или закрытие до расшифровки всех
фрагментов, зависшая сессия, затор отправки, сбой фрагмента, тайм-аут, серверная ошибка сессии,
`429`/`5xx` при выдаче ключа сессии) распознавание повторяется автоматически: до трёх попыток с
паузами 1 с и 3 с, каждая — в новой сессии. Ошибки входа, формата записи, отмена и постоянные ошибки
запроса (`invalid_request_error`, например неверная модель) не повторяются; частичный текст никогда
не выдаётся за успех. Сетевой сбой при обновлении входа тоже не повторяется: refresh-токен
одноразовый, поэтому после него нужен `codex login`.

**Приватность.** Аудио уходит только в OpenAI и нигде не сохраняется. Единственная локальная
запись — обновлённая пара токенов обратно в `~/.codex/auth.json`, и только если там всё ещё лежит
тот же refresh-токен. Вход — существующий `codex login` (вход по API-ключу не подходит).

**Ограничения.** Нужен вход ChatGPT/Codex; режима с API-ключом нет; Windows не тестировался;
`chunkSeconds` больше ~60 с не проверялся.
