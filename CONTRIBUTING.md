# Contributing

Thanks for taking the time to improve this bundle. It is a small, dependency-free DSH package, so the
loop is short.

## What this repository is

A DeepSeek Harness **bundle**: `index.js` (Host plugin), `cordis.patch.yml` (Loader patch), locale
metadata, an icon, and documentation. There is no build step, no test framework, and no runtime
dependency. The plugin registers one recognizer with DSH's `speechToText` service.

## Set up

```sh
git clone https://github.com/eagurin/dsh-codex-stt.git
cd dsh-codex-stt
node --check index.js
node scripts/check.mjs
```

To try it in a running Harness, install this directory from **Plugins → Add plugin** (a local
directory is accepted) and toggle the bundle after each edit. Host code reloads on a profile
recomposition, not when a file is saved; toggling the bundle is the fastest way to apply a change.

## Before opening a pull request

- [ ] `node --check index.js` passes.
- [ ] `node scripts/check.mjs` passes.
- [ ] The change keeps `package.json` `files`/`exports`, the patch row names, and the package name in
      sync.
- [ ] User-visible strings in the Voice Input toolbar are short Russian sentences; the toolbar renders
      them verbatim, on one line, with ellipsis.
- [ ] No token, transcript, or audio content is logged, cached, or written outside
      `~/.codex/auth.json` (rotated token pair only).
- [ ] The README and `docs/` describe only behaviour that was actually observed. State what was not
      verified.

## Style

- Plain ESM, no TypeScript, no new runtime dependencies. If a dependency is truly needed, open an
  issue first.
- Register everything inside `apply` through `ctx.effect`, and return a disposer.
- Keep functions small and documented with JSDoc; the file is read by people debugging a broken
  microphone.
- Prefer editing the existing options over adding new ones. Every new knob needs documentation and a
  quality note.

## Commits and pull requests

- One logical change per commit; describe the behaviour change, not the file list.
- Reference the issue number when one exists.
- Pull requests that change recognition defaults must include the before/after transcripts and the
  command used to produce them, following `docs/quality.md`.
- Do not bump the version in a pull request; the release commit does that together with `CHANGELOG.md`.

## Reporting a bug

Use the bug report template and include: DSH version, OS, the exact error text from the recording
toolbar, and whether the bundle row is active. Never paste `~/.codex/auth.json` or any part of a
token; the file contains a live credential.


## Never publish real dictation

Recognition changes are easiest to review with before/after transcripts. Use synthetic speech
(for example macOS `say` output written to a file) or short invented phrases. Do not paste a
transcript of your own or anyone else's real recording into an issue, a PR, or a commit: dictated
speech is private data, and this repository is public.
