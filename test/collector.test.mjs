import test from 'node:test'
import assert from 'node:assert/strict'
import { internals } from '../index.js'

const { createCollector, collectorText, jwtExpiresAt, withTimeout, parseEvent, cleanTranscript } = internals

function completed(collector, itemId, transcript) {
  collector.handle({ type: 'conversation.item.input_audio_transcription.completed', item_id: itemId, transcript })
}

test('completed transcripts are joined in audio order even when events arrive reordered', () => {
  const collector = createCollector()
  // Arrival order is b, a, but the chain says a came first (previous_item_id links).
  collector.handle({ type: 'input_audio_buffer.committed', item_id: 'a', previous_item_id: null })
  collector.handle({ type: 'input_audio_buffer.committed', item_id: 'b', previous_item_id: 'a' })
  completed(collector, 'b', 'второй')
  completed(collector, 'a', 'первый')
  assert.deepEqual(collector.order, ['a', 'b'])
  assert.equal(collectorText(collector), 'первый второй')
})

test('a broken chain falls back to arrival order instead of dropping items', () => {
  const collector = createCollector()
  collector.handle({ type: 'input_audio_buffer.committed', item_id: 'a', previous_item_id: null })
  collector.handle({ type: 'input_audio_buffer.committed', item_id: 'c', previous_item_id: 'missing' })
  completed(collector, 'a', 'один')
  completed(collector, 'c', 'два')
  assert.deepEqual(collector.order, ['a', 'c'])
  assert.equal(collectorText(collector), 'один два')
})

test('duplicate commits are recorded once', () => {
  const collector = createCollector()
  collector.handle({ type: 'input_audio_buffer.committed', item_id: 'a' })
  collector.handle({ type: 'input_audio_buffer.committed', item_id: 'a' })
  completed(collector, 'a', 'текст')
  assert.deepEqual(collector.order, ['a'])
  assert.equal(collector.settled, 1)
})

test('unmatched transcripts are still returned', () => {
  const collector = createCollector()
  completed(collector, '', 'без id')
  assert.equal(collectorText(collector), 'без id')
})

test('a failed transcription settles without text', () => {
  const collector = createCollector()
  collector.handle({ type: 'input_audio_buffer.committed', item_id: 'a' })
  collector.handle({ type: 'conversation.item.input_audio_transcription.failed', item_id: 'a' })
  assert.equal(collector.pending.length, 0)
  assert.equal(collectorText(collector), '')
})

test('the first error is kept and trimmed', () => {
  const collector = createCollector()
  collector.handle({ type: 'error', error: { message: 'line one\n\nline two   ' } })
  collector.handle({ type: 'error', error: { message: 'second' } })
  assert.equal(collector.error, 'OpenAI: line one line two')
})

test('a session error keeps the server classification', () => {
  const server = createCollector()
  server.handle({ type: 'error', error: { type: 'server_error', message: 'boom' } })
  assert.equal(server.errorRetryable, true)

  const limited = createCollector()
  limited.handle({ type: 'error', error: { type: 'rate_limit_error', code: 'rate_limit_exceeded', message: 'slow down' } })
  assert.equal(limited.errorRetryable, true)

  const permanent = createCollector()
  permanent.handle({ type: 'error', error: { type: 'invalid_request_error', message: 'bad model' } })
  assert.equal(permanent.error, 'OpenAI: bad model')
  assert.equal(permanent.errorRetryable, false)

  const unknown = createCollector()
  unknown.handle({ type: 'error', error: { message: 'no type' } })
  assert.equal(unknown.errorRetryable, false)

  // The first error decides both the message and the classification.
  const mixed = createCollector()
  mixed.handle({ type: 'error', error: { type: 'invalid_request_error', message: 'first' } })
  mixed.handle({ type: 'error', error: { type: 'server_error', message: 'second' } })
  assert.equal(mixed.error, 'OpenAI: first')
  assert.equal(mixed.errorRetryable, false)
})

test('unknown and malformed events are ignored', () => {
  const collector = createCollector()
  for (const event of [null, {}, { type: 'something.else' }, { type: 'error' }, { type: 'error', error: {} }]) {
    collector.handle(event)
  }
  assert.equal(collector.error, 'OpenAI: неизвестная ошибка')
  assert.deepEqual(collector.order, [])
})

test('jwtExpiresAt reads exp and tolerates garbage', () => {
  const payload = Buffer.from(JSON.stringify({ exp: 1700000000 })).toString('base64url')
  assert.equal(jwtExpiresAt(`header.${payload}.sig`), 1700000000)
  assert.equal(jwtExpiresAt('not-a-jwt'), undefined)
  assert.equal(jwtExpiresAt('a.' + Buffer.from('{}').toString('base64url') + '.c'), undefined)
  assert.equal(jwtExpiresAt('a.' + Buffer.from('not json').toString('base64url') + '.c'), undefined)
})

test('withTimeout aborts when either the caller or the timer fires', async () => {
  const controller = new AbortController()
  const composed = withTimeout(controller.signal, 60_000)
  controller.abort(new Error('cancelled'))
  await assert.rejects(() => Promise.resolve().then(() => composed.throwIfAborted()), /cancelled/)
  const fast = withTimeout(new AbortController().signal, 10)
  // `AbortSignal.timeout` timers are unref'd and do not keep the event loop
  // alive; without this interval the loop drains while the test is still
  // awaiting the abort and the Node 22 test runner reports a pending promise.
  const keepAlive = setInterval(() => {}, 5)
  try {
    await assert.rejects(
      () => new Promise((resolve, reject) => fast.addEventListener('abort', () => reject(fast.reason), { once: true })),
      /abort/i,
    )
  } finally {
    clearInterval(keepAlive)
  }
})

test('parseEvent accepts strings and binary frames and rejects junk', () => {
  assert.deepEqual(parseEvent('{"type":"x"}'), { type: 'x' })
  assert.deepEqual(parseEvent(Buffer.from('{"type":"y"}')), { type: 'y' })
  assert.equal(parseEvent('{'), undefined)
  assert.equal(parseEvent('null'), undefined)
  assert.equal(parseEvent('42'), undefined)
})

test('transcript text is cleaned of control characters and bounded', () => {
  assert.equal(cleanTranscript('  a\u001b[31mb\n\tc  '), 'a [31mb c')
  assert.equal(cleanTranscript('x'.repeat(200_000)).length, 100_000)
})

test('a completion without a commit is still returned but cleaned', () => {
  const collector = createCollector()
  collector.handle({ type: 'conversation.item.input_audio_transcription.completed', transcript: '  без commits\u0007 ' })
  assert.equal(collectorText(collector), 'без commits')
})

test('collector order does not degrade on many commits', () => {
  const collector = createCollector()
  for (let index = 0; index < 2000; index += 1) {
    collector.handle({ type: 'input_audio_buffer.committed', item_id: `i${index}`, previous_item_id: index === 0 ? null : `i${index - 1}` })
  }
  assert.equal(collector.order.length, 2000)
  assert.equal(collector.order[1999], 'i1999')
})
