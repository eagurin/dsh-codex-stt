# Troubleshooting

## Triage in four checks

1. **Is the bundle running?** `plugin_manager(action="list_plugins")` (paginated) must show
   `include:speech-to-text-codex` with `enabled: true` and `fiberPhase: "active"`.
2. **Is Voice Input enabled?** `plugin_manager(action="list_bundles")` →
   `@deepseek-ai/dsh-experimental-voice-input-bundle` must be `enabled: true`. Without it this bundle
   stays `pending (waiting for service: speechToText)`.
3. **Is the page fresh?** The client plugin mounts at page load. Reload with ⌘R / Ctrl+R after any
   install or toggle.
4. **Is there a sign-in?** `~/.codex/auth.json` must exist and contain `tokens.access_token`
   (`auth_mode: "chatgpt"`). Inspect keys only, never values:

   ```sh
   python3 -c "import json;d=json.load(open('$HOME/.codex/auth.json'));print(d.get('auth_mode'), sorted(d.get('tokens',{})))"
   ```

## Where the microphone should be

Between the model selector and **Send**, inside the composer tool row. It is the Voice Input bundle's
own control; this plugin does not add a second button. If the row is there but greyed out, the Voice
Input service reports no ready recognizer — check the bundle rows above.

## Error messages

The recording toolbar shows the provider's message verbatim, on one line, with ellipsis. The plugin
keeps those messages short and actionable on purpose.

| Message | Meaning | Fix |
|---|---|---|
| «Вход Codex не найден. Выполните codex login и повторите.» | `~/.codex/auth.json` is missing | `codex login`, then retry |
| «Не удалось прочитать вход Codex. Выполните codex login.» | The file exists but is unreadable (permissions, disk) | Check permissions; sign in again |
| «Файл входа Codex повреждён. Выполните codex login.» | The file is not valid JSON | `codex login` |
| «Вход Codex просрочен. Выполните codex login и повторите.» | No refresh token to renew the access token | `codex login` |
| «Вход Codex истёк. Выполните codex login и повторите.» | The refresh token was already rotated or revoked (often by the Codex CLI or another plugin) | `codex login`; avoid signing in from two clients simultaneously |
| «Обновление входа Codex не удалось (N). Повторите позже.» | The token endpoint answered `429`/`5xx` | Retry later; the grant is still valid |
| «OpenAI не принял вход Codex. Выполните codex login.» | The sign-in does not cover Realtime | Sign in again with an account that has Codex access |
| «OpenAI не открыл сессию (N). Повторите позже.» | The client-secret endpoint refused the session (`N` = HTTP status) | Retry; if `400`, check `model` in the bundle patch |
| «OpenAI не выдал ключ сессии. Повторите попытку.» | Unexpected response shape | Retry; update the bundle if it repeats |
| «Нет соединения с OpenAI. Проверьте сеть.» | DNS, proxy, or firewall blocked the WebSocket | Check network and proxy settings |
| «OpenAI не ответил за 20 секунд. Повторите попытку.» | The connection handshake stalled | Retry; check proxy latency |
| «OpenAI закрыл соединение (N). Повторите попытку.» / «Соединение с OpenAI закрылось (N)…» | The server ended the session mid-transcription | Retry; on `4001`/`4003` verify the sign-in |
| «OpenAI: …» | An error event from the session, forwarded | The text names the parameter or limit |
| «Формат записи не поддерживается.» / «Запись не читается.» / «Запись слишком короткая.» | The recorded WAV did not match the expected canonical form | Report a bug with the DSH version; this should not happen through the UI |

## Common situations

**Hermes is signed in, the plugin says there is no sign-in.** Hermes stores its Codex tokens in
`~/.hermes/auth.json`; this plugin reads the standard Codex file. Run `codex login` once.

**Two clients fight over the refresh token.** Refresh tokens are single-use. If the Codex CLI rotates
one while DSH refreshes, the loser gets «Вход Codex истёк». Sign in again from the client you want to
keep active, and let that client refresh from then on.

**A long recording stops early.** The recorder caps at `maxDurationSeconds`, which this bundle sets to
600 s. If a 2-minute cap comes back, the `api-speech-to-text` override in the bundle patch was removed
or overridden by a later profile patch — check the last matching entry.

**The microphone disappeared after updating DSH.** Re-enable **Voice input** and this bundle, then
reload. If the bundle row is `failed`, reinstall it: `plugin_manager(action="install_bundle", target="git+https://github.com/eagurin/dsh-codex-stt.git")`.

**I want the local recognizer back.** Delete the `speech-to-text-sensevoice: disabled` entry from the
bundle patch (or override it with `disabled: false` in the profile patch), then toggle the bundle.
SenseVoice will ask to download its model on first use.

**Changing the model or prompt.** Edit the `speech-to-text-codex` row in `cordis.patch.yml`, toggle the
bundle to recompose, and try a short recording. See `docs/quality.md` for what each knob buys.

## Reporting a problem

Open an issue with the exact toolbar text, the DSH version, the operating system, the output of
`plugin_manager(action="list_plugins")` filtered to the `speech-*` entries, and the last few lines of
the DSH log if the page showed a crash. Never include tokens or `auth.json` contents.

| «Вход Codex не выполнен. Выполните codex login и повторите.» | Файл входа есть, но в нём нет access token (часто это вход по API-ключу) | `codex login` с входом ChatGPT |
| «Обновление входа Codex не вернуло токен. Выполните codex login.» | Ответ на обновление токена пришёл без токена | `codex login` |
| «Нет соединения с OpenAI. Проверьте сеть и повторите.» | Сеть или прокси не пускают `api.openai.com` / `auth.openai.com` | Проверить доступ и повторить |

> Плагин читает и **перезаписывает** файл `authFile` при обновлении входа. Указывайте там только
> Codex `auth.json`.
