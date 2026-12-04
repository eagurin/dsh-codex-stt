# AGENTS.md

Instructions for an AI agent installing, verifying, or removing **dsh-codex-stt** in DeepSeek
Harness (DSH). Humans should read [README.md](README.md) instead.

This repository is a DSH **bundle**: a Host plugin (`index.js`) plus a Loader patch
(`cordis.patch.yml`), locales, an icon, and unit tests. It has no build step. Its only dependency is
`@deepseek-ai/schemastery`, used for the row `Config` schema. It does not run on its own; it adds a
speech recognizer to DSH's shipped **Voice Input** service.

## What it changes in the profile

| Row | Change |
|---|---|
| `speech-to-text-codex` | New Host plugin row: registers the `codex-realtime` recognizer. |
| `speech-to-text` | `defaultProvider: codex-realtime`, `language: ru`. |
| `speech-to-text-sensevoice` | Disabled (no ~1 GB local model download). |
| `api-speech-to-text` | Recording limits raised to 600 s / 24 MiB. |
| `ui-voice-input` | Unchanged; the bundle needs this shipped row for the microphone and the Remote. |

The plugin reads `~/.codex/auth.json`, mints a short-lived OpenAI Realtime client secret, and streams
the recording to `api.openai.com`. It writes nothing outside the DSH profile except a rotated token
pair back into that same auth file (only when the file still holds the refresh token it presented),
and it never prints token values.

## Preconditions — check, do not assume

1. **The `plugin_manager` tool is available.** If it is not, tell the user to install from
   **Plugins → Add plugin** in the DSH app and stop; do not edit the profile by hand.
2. **The Voice Input bundle is enabled.**
   `plugin_manager(action="list_bundles")` → find `@deepseek-ai/dsh-experimental-voice-input-bundle`.
   If `enabled` is false, run `plugin_manager(action="set_bundle", target="@deepseek-ai/dsh-experimental-voice-input-bundle", enabled=true)`
   **before** installing this bundle. Bundle layers apply in selection order: this bundle's patch must
   come after Voice Input's, or its `speech-to-text`/`speech-to-text-sensevoice` overrides target rows
   that do not exist yet, so they are skipped and `sensevoice-local` stays selected. The plugin cannot
   detect that case (SenseVoice is registered); it only repairs a selection that names no registered
   provider. Enable Voice Input first, or toggle this bundle after enabling it.
3. **A Codex sign-in exists.** Check that `~/.codex/auth.json` parses and contains
   `tokens.access_token` and `auth_mode: "chatgpt"`. Check *presence only* — never print or copy token
   values. If the file is missing or has no access token, stop and ask the user to run `codex login`
   (or sign in with the Codex app), then continue. Do not implement an OAuth flow yourself.
4. **The Host is supported.** macOS or Linux. If `install_bundle` reports `unsupported-platform`,
   stop and report it.

## Install

1. Install the bundle from Git:

   ```text
   plugin_manager(action="install_bundle", target="git+https://github.com/eagurin/dsh-codex-stt.git#v0.4.0")
   ```

   Pin the tag: an unpinned URL installs whatever `main` contains next, and this plugin reads and
   rewrites a live ChatGPT credential, so a moving target is not acceptable. A local checkout works
   too: pass its absolute directory as `target`. The call needs the profile-write permission your
   session already has (or an approval); if it is rejected, ask the user to approve it or to install
   from **Plugins → Add plugin** — do not raise the session's permission preset yourself.

2. Read the result. `application: applied` means the change is live. `restart-required` means the
   user must restart DSH before it takes effect. Any `warnings` entry must be resolved, not ignored.

3. Verify the rows. `plugin_manager(action="list_plugins")` is paginated; page through it
   (`offset`/`limit`) and require:

   | Entry id | Expected |
   |---|---|
   | `include:speech-to-text-codex` | `enabled: true`, `fiberPhase: "active"` |
   | `include:speech-to-text` | `active` |
   | `include:api-speech-to-text` | `active` |
   | `include:ui-voice-input` | `active` |
   | `include:speech-to-text-sensevoice` | `enabled: false` |

   If any override was skipped, the DSH log carries `patch: entry "speech-to-text" not found` and the
   rows above will not match: toggle this bundle off and on with Voice Input already enabled.

4. Tell the user to **reload the DSH Web page** (⌘R / Ctrl+R). The client plugin mounts at page load;
   without a reload the microphone does not appear.

5. Ask the user to test: microphone between the model selector and **Send** → allow access → say
   “DeepSeek Harness” → **Stop**. The transcript should appear in the draft within a few seconds and
   must not be sent automatically.

If the plugin row stays `pending (waiting for service: speechToText)`, Voice Input is not enabled —
go back to precondition 2 and recompose by toggling this bundle off and on.

## Rules

- Never edit `~/.dsh/profiles/*/package.json`, `cordis.patch.yml`, `cordis.yml`, or anything inside
  the DSH application bundle. Use `plugin_manager` only.
- Never run `pnpm`, `npm`, or `git` inside the DSH profile directory.
- Never print, copy, or transmit the contents of `~/.codex/auth.json`, and never send audio to any
  endpoint other than the plugin's own path.
- Do not add `keywords` or `prompt` entries containing the user's private data, names, or credentials
  unless the user explicitly asks.
- Do not describe capabilities the plugin lacks: there are no live partial captions, no auto-send, no
  speaker labels, and no support for Windows (untested).
- Keep the user's existing sign-in, sessions, and other plugins untouched. Installing this bundle must
  not remove or reconfigure any other bundle.

## Report after installation

Answer the user in their language, using exactly these sections:

1. **What was installed** — `dsh-codex-stt` version, installed from GitHub, and that it registers the
   `codex-realtime` recognizer for Voice Input.
2. **What changed** — the five rows from the table above, in plain language: which recognizer is now
   default, that SenseVoice is off, that recordings may last 10 minutes.
3. **How to use it** — reload the page; microphone between the model selector and Send; allow the
   microphone; speak; **Stop**; edit and send the text yourself. Mention the 10-minute cap.
4. **Settings** — provider and language are in **Plugins → Voice input**; the model and prompt are in
   the `speech-to-text-codex` row of the bundle patch.
5. **Privacy** — audio goes to OpenAI only; nothing is stored; the plugin reads the local Codex
   sign-in and writes back a rotated token pair when it refreshes one.
6. **Limitations** — no live captions, text appears after Stop; Russian error messages; quality
   depends on the microphone.
7. **Verification** — what you checked (rows active, bundle applied) and what only the user can
   confirm (the microphone works in the page, the transcript is correct).
8. **Rollback** — remove the bundle in **Plugins** and reload; Voice Input returns to the local
   recognizer.

Do not claim the feature works end-to-end before the user confirms the transcript; say plainly that
the page behaviour is unverified from your side.

## Updating and removing

- **Update:** the profile keeps the git spec, not the installed commit, so reinstalling the same spec
  follows the branch or tag. Run `plugin_manager(action="remove_bundle", target="dsh-codex-stt")`,
  install the new pinned tag, and verify the rows as above.
- **Remove:** `plugin_manager(action="remove_bundle", target="dsh-codex-stt")`, then reload the page.
  Voice Input stays enabled and its local recognizer becomes available again. Nothing under `~/.codex`
  is deleted.

## Failure playbook

| Observation | Action |
|---|---|
| `install_bundle` → git connection failure | Ask the user to check network or proxy access to `github.com`; retry once. |
| `invalid-spec` | Use `git+https://github.com/eagurin/dsh-codex-stt.git` exactly. |
| Row `pending (waiting for service: speechToText)` | Enable Voice Input first, then toggle this bundle. |
| Row `failed` | Read the message; most often a malformed `cordis.patch.yml`. Reinstall from the repo rather than patching the profile. |
| User sees «Вход Codex не найден» | `~/.codex/auth.json` is missing → `codex login`. |
| User sees «Вход Codex истёк» | Another client rotated the refresh token → `codex login` again. |
| User sees «OpenAI не принял вход Codex» | The sign-in no longer covers Realtime → `codex login` again. |
| Microphone missing after install | The page was not reloaded, or Voice Input is off. |

## Repository conventions (when changing this repo)

- Plain ESM only: no build, no TypeScript; the only dependency is the config-schema package.
- Keep every resource inside `apply` and return its disposer through `ctx.effect`.
- Run `node --check index.js`, `node scripts/check.mjs` and `node --test test/` before committing; CI
  runs all three.
- Keep `package.json` `files`, `exports`, `cordis.patch.yml` row names, and the package name in sync.
- Write user-visible errors as short Russian sentences: the toolbar wraps them in its own "Speech recognition failed: …" line and ellipsizes them.
- Do not add model tool calls or Session events; this plugin only contributes a recognizer.
