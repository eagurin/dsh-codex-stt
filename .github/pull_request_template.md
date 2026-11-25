# Pull request

## What changes

<!-- One paragraph: the behaviour before and after. -->

## Why

<!-- The problem, and the issue it closes. -->

## How it was verified

<!--
Include the DSH version and the command or recording you used. Recognition
changes must include before/after transcripts, as described in docs/quality.md. Use synthetic
audio (for example `say` output) or invented phrases — never a real dictation.
-->

## Checklist

- [ ] `node --check index.js` passes
- [ ] `node scripts/check.mjs` passes
- [ ] `package.json` `files`/`exports`, the patch row names, and the package name still agree
- [ ] No token, transcript, or audio content is logged or written outside `~/.codex/auth.json`
- [ ] User-visible toolbar strings stay short, Russian, and actionable
- [ ] README and `docs/` describe only behaviour that was observed; anything unverified is stated
- [ ] `CHANGELOG.md` has an entry under "Unreleased" for a user-visible change
