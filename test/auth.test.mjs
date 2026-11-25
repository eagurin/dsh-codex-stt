import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { internals } from '../index.js'

const { readAuth, persistTokens } = internals

function scratch() {
  return mkdtempSync(join(tmpdir(), 'stt-auth-'))
}

/** Write a sign-in file the way Codex does: 0600. */
function writeSignIn(file, value) {
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value))
  chmodSync(file, 0o600)
}

test('a missing sign-in produces an actionable message', async () => {
  const dir = scratch()
  try {
    await assert.rejects(() => readAuth(join(dir, 'nope.json')), /codex login/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a corrupt sign-in is reported as corrupt, not as missing', async () => {
  const dir = scratch()
  try {
    const file = join(dir, 'auth.json')
    writeSignIn(file, '{not json')
    await assert.rejects(() => readAuth(file), /повреждён/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a valid sign-in is returned as an object', async () => {
  const dir = scratch()
  try {
    const file = join(dir, 'auth.json')
    writeSignIn(file, { auth_mode: 'chatgpt', tokens: { access_token: 'a', refresh_token: 'r' } })
    const auth = await readAuth(file)
    assert.equal(auth.auth_mode, 'chatgpt')
    assert.equal(auth.tokens.refresh_token, 'r')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('renewed tokens are written atomically, keep other fields, and stay private', async () => {
  const dir = scratch()
  try {
    const file = join(dir, 'auth.json')
    writeSignIn(file, { auth_mode: 'chatgpt', tokens: { access_token: 'old', refresh_token: 'old-r', id_token: 'id' }, extra: 1 })
    const auth = await readAuth(file)
    await persistTokens(file, auth, { access_token: 'new', refresh_token: 'new-r' })
    const written = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(written.tokens.access_token, 'new')
    assert.equal(written.tokens.refresh_token, 'new-r')
    assert.equal(written.tokens.id_token, 'id', 'an unrelated token field was dropped')
    assert.equal(written.extra, 1, 'an unrelated top-level field was dropped')
    assert.equal(written.auth_mode, 'chatgpt')
    assert.equal(typeof written.last_refresh, 'string')
    assert.equal(statSync(file).mode & 0o777, 0o600, 'the sign-in file is not private')
    // No temporary file survives a successful write.
    assert.deepEqual(readdirFiles(dir), ['auth.json'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function readdirFiles(dir) {
  return readdirSync(dir).sort()
}

test('a sign-in readable by other users is refused with an actionable message', async () => {
  const dir = scratch()
  try {
    const file = join(dir, 'auth.json')
    writeSignIn(file, { tokens: { access_token: 'a', refresh_token: 'r' } })
    chmodSync(file, 0o644)
    await assert.rejects(() => readAuth(file), /chmod 600/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a directory or a missing file is reported clearly', async () => {
  const dir = scratch()
  try {
    await assert.rejects(() => readAuth(dir), /обычным файлом/)
    await assert.rejects(() => readAuth(join(dir, 'absent.json')), /codex login/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a rotation performed by another client is adopted, not overwritten', async () => {
  const dir = scratch()
  try {
    const file = join(dir, 'auth.json')
    writeSignIn(file, { tokens: { access_token: 'a1', refresh_token: 'r1' } })
    const snapshot = await readAuth(file)
    // Another client rotates the grant while our refresh request is in flight.
    writeSignIn(file, { tokens: { access_token: 'a2', refresh_token: 'r2' } })
    const result = await persistTokens(file, snapshot, { access_token: 'a', refresh_token: 'r-plugin' })
    assert.equal(result.adopted, true)
    const onDisk = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(onDisk.tokens.refresh_token, 'r2', 'the other client’s rotation was discarded')
    assert.equal(onDisk.tokens.access_token, 'a2')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a failed write leaves no temporary credential file behind', async () => {
  const dir = scratch()
  try {
    const file = join(dir, 'auth.json')
    writeSignIn(file, { tokens: { access_token: 'a1', refresh_token: 'r1' } })
    const snapshot = await readAuth(file)
    // A directory at the target path makes rename fail after the temp file exists.
    const blocked = join(dir, 'blocked.json')
    rmSync(blocked, { force: true })
    const { mkdirSync } = await import('node:fs')
    mkdirSync(blocked)
    await assert.rejects(() => persistTokens(blocked, snapshot, { access_token: 'x', refresh_token: 'y' }))
    assert.deepEqual(readdirSync(dir).filter(name => name.includes('.tmp')), [], 'a token temp file survived')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
