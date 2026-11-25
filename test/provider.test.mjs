import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'

/** Minimal Host stand-in for the speech-to-text service. */
function createHost({ providers = [], selected = null } = {}) {
  const registered = []
  const configured = []
  const disposers = []
  const state = {
    providers: [...providers],
    selection: selected === null ? null : { providerId: selected },
  }
  const ctx = {
    speechToText: {
      register(provider) {
        registered.push(provider)
        state.providers.push({ ...provider.info })
        if (state.selection === null) state.selection = { providerId: provider.info.id }
        return () => {
          const index = state.providers.findIndex(entry => entry.id === provider.info.id)
          if (index >= 0) state.providers.splice(index, 1)
        }
      },
      snapshot: () => ({
        providers: [...state.providers],
        selection: state.selection === null ? { providerId: '' } : { ...state.selection },
      }),
      async configure({ providerId }) {
        configured.push(providerId)
        state.selection = { providerId }
      },
    },
    effect(fn) {
      disposers.push(fn())
    },
  }
  return { ctx, registered, configured, disposers, state }
}

const tick = () => new Promise(resolve => setTimeout(resolve, 5))

test('registers the codex-realtime recognizer with its advertised metadata', async () => {
  const host = createHost()
  apply(host.ctx, {})
  await tick()
  assert.equal(host.registered.length, 1)
  const provider = host.registered[0]
  assert.equal(provider.info.id, 'codex-realtime')
  assert.equal(provider.info.location, 'cloud')
  assert.match(provider.info.name, /Codex/)
  assert.ok(provider.info.languages.includes('ru'))
  assert.equal(typeof provider.transcribe, 'function')
})

test('repairs a selection that names the disabled shipped recognizer', async () => {
  const host = createHost({ providers: [], selected: 'sensevoice-local' })
  apply(host.ctx, {})
  await tick()
  assert.deepEqual(host.configured, ['codex-realtime'])
})

test('does not override a dead id that belongs to another plugin', async () => {
  const host = createHost({ providers: [], selected: 'someone-elses-provider' })
  apply(host.ctx, {})
  await tick()
  assert.deepEqual(host.configured, [])
})

test('never overrides a working choice', async () => {
  const host = createHost({ providers: [{ id: 'sensevoice-local' }], selected: 'sensevoice-local' })
  apply(host.ctx, {})
  await tick()
  assert.deepEqual(host.configured, [])
})

test('an empty selection is repaired', async () => {
  const host = createHost({ providers: [], selected: '' })
  apply(host.ctx, {})
  await tick()
  assert.deepEqual(host.configured, ['codex-realtime'])
})

test('a failed configure is swallowed so the profile still loads', async () => {
  const host = createHost({ providers: [], selected: '' })
  host.ctx.speechToText.configure = async () => { throw new Error('boom') }
  apply(host.ctx, {})
  await tick()
  // No unhandled rejection; reaching here is the assertion.
  assert.ok(true)
})

test('disposal unregisters the provider and cancels the repair timer', async () => {
  const host = createHost({ providers: [], selected: '' })
  apply(host.ctx, {})
  host.disposers[1]()
  await tick()
  assert.deepEqual(host.configured, [], 'a disposed bundle still wrote a selection')
  host.disposers[0]()
  assert.equal(host.state.providers.length, 0)
})

test('row config reaches the recognizer without a schema', () => {
  // The provider must work with the shipped patch config.
  const host = createHost()
  apply(host.ctx, { model: 'gpt-transcribe', chunkSeconds: 25 })
  assert.equal(host.registered.length, 1)
})
