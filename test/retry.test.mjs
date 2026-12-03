import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, internals } from '../index.js'
import { wav } from './helpers.mjs'

const CLIENT_SECRETS_URL = 'https://api.openai.com/v1/realtime/client_secrets'
const OAUTH_TOKEN_URL = 'https://auth.openai.com/oauth/token'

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
  writeFileSync(file, JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: token, refresh_token: 'refresh-token' } }))
  chmodSync(file, 0o600)
  return file
}

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'stt-retry-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function recording() {
  return new Uint8Array(wav({ frames: 16000, sample: () => 2000 }))
}

/** The plugin's test hook: shorten the delays and keep the attempt count explicit. */
function overrideRetryPolicy(t, { attempts, backoffMs }) {
  const policy = internals.retryPolicy
  assert.ok(policy && typeof policy === 'object', 'internals.retryPolicy must be exported for tests')
  const originalAttempts = policy.attempts
  const originalBackoff = Array.isArray(policy.backoffMs) ? [...policy.backoffMs] : policy.backoffMs
  policy.attempts = attempts
  policy.backoffMs = [...backoffMs]
  t.after(() => {
    policy.attempts = originalAttempts
    policy.backoffMs = originalBackoff
  })
}

/**
 * A WebSocket stand-in with just enough surface for the provider: listeners,
 * recorded sends, and explicit events the test drives.
 */
class FakeWebSocket {
  static instances = []

  static reset() {
    FakeWebSocket.instances = []
  }

  constructor(url, protocols) {
    this.url = url
    this.protocols = protocols
    this.bufferedAmount = 0
    this.sent = []
    this.listeners = new Map()
    this.closed = false
    this.closeCode = undefined
    FakeWebSocket.instances.push(this)
  }

  addEventListener(type, listener, options) {
    if (!this.listeners.has(type)) this.listeners.set(type, [])
    this.listeners.get(type).push({ listener, once: options?.once === true })
  }

  removeEventListener(type, listener) {
    const list = this.listeners.get(type)
    if (list) this.listeners.set(type, list.filter((entry) => entry.listener !== listener))
  }

  send(data) {
    this.sent.push(JSON.parse(data))
  }

  close(code) {
    this.closed = true
    this.closeCode = code
  }

  emit(type, event) {
    const list = [...(this.listeners.get(type) ?? [])]
    for (const entry of list) {
      if (entry.once) this.removeEventListener(type, entry.listener)
      entry.listener(event)
    }
  }

  emitOpen() {
    this.emit('open', {})
  }

  emitMessage(payload) {
    this.emit('message', { data: JSON.stringify(payload) })
  }

  emitError() {
    this.emit('error', {})
  }

  emitClose(code = 1006) {
    this.emit('close', { code })
  }
}

function installWebSocket(t) {
  const original = globalThis.WebSocket
  FakeWebSocket.reset()
  globalThis.WebSocket = FakeWebSocket
  t.after(() => {
    globalThis.WebSocket = original
    FakeWebSocket.reset()
  })
  return FakeWebSocket
}

/** Replace fetch and count the two endpoints the plugin uses. */
function installFetch(t, handlers) {
  const original = globalThis.fetch
  const calls = { mint: 0, refresh: 0, other: 0 }
  globalThis.fetch = async (url) => {
    if (url === CLIENT_SECRETS_URL) {
      calls.mint += 1
      return await handlers.mint(calls.mint)
    }
    if (url === OAUTH_TOKEN_URL) {
      calls.refresh += 1
      return await handlers.refresh(calls.refresh)
    }
    calls.other += 1
    throw new Error(`unexpected fetch: ${url}`)
  }
  t.after(() => {
    globalThis.fetch = original
  })
  return calls
}

function mintResponse() {
  return { ok: true, status: 200, json: async () => ({ value: 'ephemeral-secret' }) }
}

function refreshedTokenResponse() {
  return {
    ok: true,
    status: 200,
    json: async () => ({ access_token: 'fresh-access-token', refresh_token: 'fresh-refresh-token' }),
  }
}

const tick = (milliseconds = 5) => new Promise((resolve) => setTimeout(resolve, milliseconds))

async function waitFor(read, description, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = read()
    if (value !== undefined && value !== null && value !== false) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${description}`)
    await tick()
  }
}

/** Wait until the provider has attached its handshake listener to this socket. */
function socketReady(socket) {
  return waitFor(() => (socket.listeners.get('open')?.length ?? 0) > 0, 'the WebSocket handshake listener')
}

async function waitForCommit(socket) {
  return await waitFor(
    () => socket.sent.find((message) => message.type === 'input_audio_buffer.commit'),
    'an input_audio_buffer.commit',
  )
}

/** Answer one commit with a committed item and its transcript. */
async function completeTurn(socket, text, itemId = 'item-1') {
  socket.emitOpen()
  await waitForCommit(socket)
  socket.emitMessage({ type: 'input_audio_buffer.committed', item_id: itemId, previous_item_id: null })
  socket.emitMessage({
    type: 'conversation.item.input_audio_transcription.completed',
    item_id: itemId,
    transcript: text,
  })
}

test('a fatal mint rejection is not retried', async (t) => {
  const dir = scratch(t)
  const calls = installFetch(t, {
    mint: async () => ({ ok: false, status: 401, json: async () => ({ error: { message: 'rejected' } }) }),
    refresh: async () => refreshedTokenResponse(),
  })
  overrideRetryPolicy(t, { attempts: 3, backoffMs: [5, 10] })
  const provider = recognizer({ authFile: signIn(dir) })
  let attempts = 0
  await assert.rejects(
    async () => {
      attempts += 1
      await provider.transcribe({ audio: recording(), language: 'ru' }, new AbortController().signal)
    },
    (error) => {
      assert.match(error.message, /OpenAI не принял вход Codex/)
      assert.equal(error.retryable, false)
      return true
    },
  )
  assert.equal(attempts, 1)
  // One 401, the forced refresh, and the mint retry after it. A second
  // transcription attempt would issue a third mint request.
  assert.equal(calls.mint, 2, 'the fatal error was retried')
})

test('a transient realtime failure is retried once with a fresh session', async (t) => {
  const dir = scratch(t)
  const calls = installFetch(t, { mint: async () => mintResponse(), refresh: async () => refreshedTokenResponse() })
  const WebSocket = installWebSocket(t)
  overrideRetryPolicy(t, { attempts: 3, backoffMs: [5, 10] })
  const provider = recognizer({ authFile: signIn(dir) })

  const pending = provider.transcribe({ audio: recording(), language: 'ru' }, new AbortController().signal)
  const first = await waitFor(() => WebSocket.instances[0], 'the first WebSocket')
  await socketReady(first)
  first.emitError()

  const second = await waitFor(() => WebSocket.instances[1], 'the second WebSocket')
  await socketReady(second)
  await completeTurn(second, 'привет')

  const result = await pending
  assert.equal(result.text, 'привет')
  assert.equal(WebSocket.instances.length, 2, 'the retry did not open a fresh session')
  assert.equal(calls.mint, 2, 'every attempt must mint a fresh client secret')
})

test('exhausted retries surface the last error message verbatim', async (t) => {
  const dir = scratch(t)
  const calls = installFetch(t, { mint: async () => mintResponse(), refresh: async () => refreshedTokenResponse() })
  const WebSocket = installWebSocket(t)
  overrideRetryPolicy(t, { attempts: 3, backoffMs: [5, 10] })
  const provider = recognizer({ authFile: signIn(dir) })

  const pending = provider.transcribe({ audio: recording(), language: 'ru' }, new AbortController().signal)
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const socket = await waitFor(() => WebSocket.instances[attempt], `WebSocket ${attempt + 1}`)
    await socketReady(socket)
    socket.emitError()
  }

  await assert.rejects(pending, (error) => {
    assert.equal(error.message, 'Нет соединения с OpenAI. Проверьте сеть.')
    assert.equal(error.retryable, true)
    return true
  })
  assert.equal(WebSocket.instances.length, 3)
  assert.equal(calls.mint, 3, 'each attempt needs its own session')
})

test('aborting during the backoff wait cancels without another attempt', async (t) => {
  const dir = scratch(t)
  const original = globalThis.fetch
  let mintCalls = 0
  let failedFirst
  const firstFailure = new Promise((resolve) => { failedFirst = resolve })
  globalThis.fetch = async () => {
    mintCalls += 1
    failedFirst()
    throw new TypeError('fetch failed')
  }
  t.after(() => {
    globalThis.fetch = original
  })
  overrideRetryPolicy(t, { attempts: 3, backoffMs: [5000, 5000] })
  const provider = recognizer({ authFile: signIn(dir) })
  const controller = new AbortController()

  const pending = provider.transcribe({ audio: recording(), language: 'ru' }, controller.signal)
  await firstFailure
  // Let the failed attempt settle and enter the backoff wait.
  await tick(20)
  const abortedAt = Date.now()
  controller.abort(new Error('Transcription cancelled.'))

  await assert.rejects(pending, /Transcription cancelled/)
  assert.equal(mintCalls, 1, 'cancellation must not start a second attempt')
  assert.ok(Date.now() - abortedAt < 1000, 'the backoff wait was not interrupted by the abort')
})

test('the attempt count override is read at call time', async (t) => {
  const dir = scratch(t)
  const calls = installFetch(t, { mint: async () => mintResponse(), refresh: async () => refreshedTokenResponse() })
  const WebSocket = installWebSocket(t)
  overrideRetryPolicy(t, { attempts: 1, backoffMs: [5, 10] })
  const provider = recognizer({ authFile: signIn(dir) })

  const pending = provider.transcribe({ audio: recording(), language: 'ru' }, new AbortController().signal)
  const socket = await waitFor(() => WebSocket.instances[0], 'the WebSocket')
  await socketReady(socket)
  socket.emitError()

  await assert.rejects(pending, /Нет соединения с OpenAI/)
  assert.equal(WebSocket.instances.length, 1, 'a one-attempt policy still retried')
  assert.equal(calls.mint, 1)
})

test('a clean first attempt makes exactly one attempt and never sleeps', async (t) => {
  const dir = scratch(t)
  const calls = installFetch(t, { mint: async () => mintResponse(), refresh: async () => refreshedTokenResponse() })
  const WebSocket = installWebSocket(t)
  overrideRetryPolicy(t, { attempts: 3, backoffMs: [5000, 5000] })
  const provider = recognizer({ authFile: signIn(dir) })

  const pending = provider.transcribe({ audio: recording(), language: 'ru' }, new AbortController().signal)
  const socket = await waitFor(() => WebSocket.instances[0], 'the WebSocket')
  await socketReady(socket)
  const startedAt = Date.now()
  await completeTurn(socket, 'готово')

  const result = await pending
  assert.equal(result.text, 'готово')
  assert.equal(WebSocket.instances.length, 1)
  assert.equal(calls.mint, 1)
  assert.ok(Date.now() - startedAt < 1000, 'a successful first attempt must not sleep')
})
