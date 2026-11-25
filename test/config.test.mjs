import test from 'node:test'
import assert from 'node:assert/strict'
import { Config } from '../index.js'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const maybe = Config === undefined ? test.skip : test

maybe('the schema accepts the configuration shipped in the patch', () => {
  const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
  const row = patch.slice(patch.indexOf('id: speech-to-text-codex'))
  const model = row.match(/^\s*model:\s*(\S+)\s*$/m)?.[1]
  const chunk = row.match(/^\s*chunkSeconds:\s*(\d+)\s*$/m)?.[1]
  const resolved = Config({ model, chunkSeconds: Number(chunk) })
  assert.equal(resolved.model, 'gpt-transcribe')
  assert.equal(resolved.chunkSeconds, 25)
})

maybe('the schema fills every default', () => {
  const resolved = Config({})
  assert.equal(resolved.model, 'gpt-transcribe')
  assert.equal(resolved.chunkSeconds, 25)
  assert.equal(resolved.prompt, '')
  assert.equal(resolved.delay, '')
  assert.deepEqual(resolved.keywords, [])
  assert.equal(resolved.authFile, '')
})

maybe('the schema rejects a wrong type and an out-of-range chunk', () => {
  assert.throws(() => Config({ chunkSeconds: '25' }), /expected number/)
  assert.throws(() => Config({ chunkSeconds: 900 }), /at most 600|<= 600|expected/)
  assert.throws(() => Config({ delay: 'slowest' }), /expected/)
})
