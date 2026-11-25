import test from 'node:test'
import assert from 'node:assert/strict'
import { internals } from '../index.js'
import { wav } from './helpers.mjs'

const { parseWav, toRealtimePcm, resample, REALTIME_RATE } = internals

test('parses a canonical 16 kHz mono PCM16 recording', () => {
  const audio = parseWav(wav({ sampleRate: 16000, frames: 1600, sample: frame => frame }))
  assert.equal(audio.sampleRate, 16000)
  assert.equal(audio.channels, 1)
  assert.equal(audio.bits, 16)
  assert.equal(audio.frames, 1600)
})

test('skips an unknown chunk before the data chunk', () => {
  const extra = { id: 'LIST', length: 4, data: Buffer.from('INFO') }
  const audio = parseWav(wav({ frames: 320, extraChunk: extra }))
  assert.equal(audio.frames, 320)
})

test('a data chunk that claims more than the file holds is clamped', () => {
  const bytes = wav({ frames: 100 })
  const declared = 12 + 24 + 4
  bytes.writeUInt32LE(0xffffff, declared)
  const audio = parseWav(bytes)
  assert.equal(audio.frames, 100)
})

test('rejects what it cannot convert', () => {
  assert.throws(() => parseWav(new Uint8Array(10)), /слишком короткая/i)
  assert.throws(() => parseWav(Buffer.from('RIFFXXXXWAVE' + 'x'.repeat(40))), /не поддерживается|не читается/i)
  assert.throws(() => parseWav(wav({ bits: 24 })), /не поддерживается/i)
  assert.throws(() => parseWav(wav({ sampleRate: 4000 })), /не поддерживается/i)
  const noData = wav({ frames: 10 })
  noData.write('JUNK', noData.indexOf('data'), 'ascii')
  assert.throws(() => parseWav(noData), /не читается/i)
})

test('stereo is downmixed by averaging the channels', () => {
  const audio = parseWav(wav({ channels: 2, frames: 4, sample: (frame, channel) => (channel === 0 ? 1000 : 3000) }))
  const pcm = toRealtimePcm(audio)
  assert.equal(pcm.readInt16LE(0), 2000)
  assert.equal(pcm.readInt16LE(2), 2000)
})

test('resampling changes the length proportionally and keeps the level', () => {
  const source = new Int16Array(1600).fill(1234)
  const out = resample(source, 16000, REALTIME_RATE)
  assert.equal(out.length, 1600 * 2 * (REALTIME_RATE / 16000))
  assert.equal(out.readInt16LE(0), 1234)
  assert.equal(out.readInt16LE(out.length - 2), 1234)
})

test('a recording already at 24 kHz is not resampled', () => {
  const audio = parseWav(wav({ sampleRate: REALTIME_RATE, frames: 2400 }))
  assert.equal(toRealtimePcm(audio).length, 4800)
})

test('digital silence is recognised before any network call', () => {
  const silent = Buffer.alloc(24000 * 2)
  assert.equal(internals.isSilent(silent), true)
  const quiet = Buffer.alloc(24000 * 2)
  quiet.writeInt16LE(-40, 100)
  assert.equal(internals.isSilent(quiet), true)
  const speech = Buffer.alloc(24000 * 2)
  speech.writeInt16LE(2000, 100)
  assert.equal(internals.isSilent(speech), false)
})
