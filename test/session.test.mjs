import test from 'node:test'
import assert from 'node:assert/strict'
import { internals } from '../index.js'

const { transcriptionSession, resolveSettings, DEFAULT_PROMPT, DEFAULT_MODEL, DEFAULT_CHUNK_SECONDS, LANGUAGES } = internals
const settings = extra => resolveSettings({ ...extra })

test('defaults are safe and documented', () => {
  const config = resolveSettings()
  assert.equal(config.model, DEFAULT_MODEL)
  assert.equal(config.chunkSeconds, DEFAULT_CHUNK_SECONDS)
  assert.equal(config.prompt, null)
  assert.deepEqual(config.keywords, [])
  assert.equal(config.delay, '')
  assert.match(config.authFile, /\.codex\/auth\.json$/)
})

test('a transcription session carries no spoken reply and a 24 kHz PCM format', () => {
  const session = transcriptionSession(settings(), 'ru')
  assert.equal(session.type, 'transcription')
  assert.equal(session.audio.input.format.type, 'audio/pcm')
  assert.equal(session.audio.input.format.rate, 24000)
  assert.equal(session.audio.input.turn_detection, null)
  assert.equal(session.audio.input.transcription.languages[0], 'ru')
  assert.equal(session.modalities, undefined)
  assert.equal(session.instructions, undefined)
})

test('the plural languages field is used for the transcription models', () => {
  for (const model of ['gpt-transcribe', 'gpt-live-transcribe']) {
    const session = transcriptionSession(settings({ model }), 'en')
    assert.deepEqual(session.audio.input.transcription.languages, ['en'])
    assert.equal(session.audio.input.transcription.language, undefined)
  }
})

test('older models get the singular language field', () => {
  for (const model of ['whisper-1', 'gpt-4o-transcribe', 'gpt-realtime-whisper']) {
    const session = transcriptionSession(settings({ model }), 'en')
    assert.equal(session.audio.input.transcription.language, 'en')
    assert.equal(session.audio.input.transcription.languages, undefined)
  }
})

test('auto omits the language hint entirely', () => {
  const session = transcriptionSession(settings(), '')
  assert.equal(session.audio.input.transcription.language, undefined)
  assert.equal(session.audio.input.transcription.languages, undefined)
  assert.equal(session.audio.input.transcription.prompt, undefined)
})

test('the Russian context hint is sent by default and can be disabled or replaced', () => {
  assert.equal(transcriptionSession(settings(), 'ru').audio.input.transcription.prompt, DEFAULT_PROMPT)
  assert.equal(transcriptionSession(settings({ prompt: '' }), 'ru').audio.input.transcription.prompt, undefined)
  assert.equal(transcriptionSession(settings({ prompt: 'мой контекст' }), 'ru').audio.input.transcription.prompt, 'мой контекст')
  assert.equal(transcriptionSession(settings(), 'en').audio.input.transcription.prompt, undefined)
})

test('delay is dropped for the model that rejects it', () => {
  assert.equal(transcriptionSession(settings({ model: 'gpt-live-transcribe', delay: 'low' }), 'ru').audio.input.transcription.delay, 'low')
  assert.equal(transcriptionSession(settings({ model: 'gpt-transcribe', delay: 'low' }), 'ru').audio.input.transcription.delay, undefined)
})

test('keywords are opt-in and sanitized', () => {
  assert.equal(transcriptionSession(settings(), 'ru').audio.input.transcription.keywords, undefined)
  const config = resolveSettings({ keywords: ['  DSH <b> ', '', 42, 'ok\r\n', 'x'.repeat(200)] })
  assert.deepEqual(config.keywords, ['DSH b', 'ok', 'x'.repeat(200)])
  assert.deepEqual(transcriptionSession(config, 'ru').audio.input.transcription.keywords, config.keywords)
})

test('settings are clamped and defensive', () => {
  assert.equal(resolveSettings({ chunkSeconds: 1 }).chunkSeconds, DEFAULT_CHUNK_SECONDS)
  assert.equal(resolveSettings({ chunkSeconds: 10_000 }).chunkSeconds, DEFAULT_CHUNK_SECONDS)
  assert.equal(resolveSettings({ chunkSeconds: '30' }).chunkSeconds, DEFAULT_CHUNK_SECONDS)
  assert.equal(resolveSettings({ chunkSeconds: 5 }).chunkSeconds, 5)
  assert.equal(resolveSettings({ model: '   ' }).model, DEFAULT_MODEL)
  assert.equal(resolveSettings({ authFile: ' /tmp/auth.json ' }).authFile, '/tmp/auth.json')
  // The override must name an auth.json, so a stray config cannot point the refresh
  // write-back at an unrelated private file.
  assert.match(resolveSettings({ authFile: '/tmp/not-auth.json' }).authFile, /\.codex\/auth\.json$/)
  assert.deepEqual(resolveSettings({ keywords: new Array(50).fill('w') }).keywords.length, 20)
})

test('the provider advertises every language the Host may select', () => {
  assert.ok(LANGUAGES.includes('auto'))
  for (const code of ['ru', 'en', 'it', 'uk', 'tr', 'zh']) assert.ok(LANGUAGES.includes(code), `missing ${code}`)
  assert.equal(new Set(LANGUAGES).size, LANGUAGES.length, 'duplicate language code')
})
