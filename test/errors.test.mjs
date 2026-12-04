import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, chmodSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, internals } from '../index.js'
import { wav } from './helpers.mjs'

/** The plugin's test hook: shorten the retry delays so a transport test does not sleep 4 s. */
function overrideRetryPolicy(t, { attempts, backoffMs }) {
  const policy = internals.retryPolicy
  const originalAttempts = policy.attempts
  const originalBackoff = Array.isArray(policy.backoffMs) ? [...policy.backoffMs] : policy.backoffMs
  policy.attempts = attempts
  policy.backoffMs = [...backoffMs]
  t.after(() => {
    policy.attempts = originalAttempts
    policy.backoffMs = originalBackoff
  })
}

/** Register the recognizer the way the Host does and return it. */
function recognizer(settings) {
  let provider
  apply({
    effect(run) { run(); return () => {} },
    speechToText: {
      register(candidate) { provider = candidate; return async () => {} },
      snapshot: () => ({ providers: [{ id: 'codex-realtime' }], selection: { providerId: 'codex-realtime' } }),
      configure: async () => {},
    },
  }, settings)
  return provider
}

/** A sign-in file the plugin accepts, with a token that never expires. */
function signIn(dir) {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')
  const token = `header.${payload}.signature`
  const file = join(dir, 'auth.json')
  writeFileSync(file, JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: token, refresh_token: 'r' } }))
  chmodSync(file, 0o600)
  return file
}

test('a transport failure during session minting is a Russian sentence, not "fetch failed"', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stt-err-'))
  const original = globalThis.fetch
  try {
    overrideRetryPolicy(t, { attempts: 3, backoffMs: [5, 10] })
    globalThis.fetch = async () => { throw new TypeError('fetch failed') }
    const provider = recognizer({ authFile: signIn(dir) })
    await assert.rejects(
      () => provider.transcribe({ audio: new Uint8Array(wav({ frames: 16000, sample: () => 2000 })), language: 'ru' }, new AbortController().signal),
      /Нет соединения с OpenAI/,
    )
  } finally {
    globalThis.fetch = original
    rmSync(dir, { recursive: true, force: true })
  }
})

test('cancellation is reported as cancellation, not as a network failure', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stt-err-'))
  const original = globalThis.fetch
  try {
    overrideRetryPolicy(t, { attempts: 3, backoffMs: [5, 10] })
    globalThis.fetch = async () => { throw new TypeError('fetch failed') }
    const provider = recognizer({ authFile: signIn(dir) })
    const controller = new AbortController()
    controller.abort(new Error('Transcription cancelled.'))
    await assert.rejects(
      () => provider.transcribe({ audio: new Uint8Array(wav({ frames: 16000 })), language: 'ru' }, controller.signal),
      /cancelled|abort/i,
    )
  } finally {
    globalThis.fetch = original
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an empty recording is an error and never reaches the network', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stt-err-'))
  const original = globalThis.fetch
  let calls = 0
  try {
    globalThis.fetch = async () => { calls += 1; throw new Error('should not be called') }
    const provider = recognizer({ authFile: signIn(dir) })
    const empty = wav({ frames: 0 })
    await assert.rejects(
      () => provider.transcribe({ audio: new Uint8Array(empty), language: 'ru' }, new AbortController().signal),
      /Запись пустая/,
    )
    assert.equal(calls, 0)
  } finally {
    globalThis.fetch = original
    rmSync(dir, { recursive: true, force: true })
  }
})

test('digital silence returns an empty transcript without a network call', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stt-err-'))
  const original = globalThis.fetch
  let calls = 0
  try {
    globalThis.fetch = async () => { calls += 1; throw new Error('should not be called') }
    const provider = recognizer({ authFile: signIn(dir) })
    const silent = wav({ frames: 16000 })
    const result = await provider.transcribe({ audio: new Uint8Array(silent), language: 'ru' }, new AbortController().signal)
    assert.equal(result.text, '')
    assert.equal(calls, 0)
  } finally {
    globalThis.fetch = original
    rmSync(dir, { recursive: true, force: true })
  }
})
