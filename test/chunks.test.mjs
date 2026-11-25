import test from 'node:test'
import assert from 'node:assert/strict'
import { internals } from '../index.js'
import { wav } from './helpers.mjs'

const { splitIntoFragments, quietSplitPoint, REALTIME_RATE, MIN_COMMIT_BYTES } = internals

/** PCM16 mono at 24 kHz, all zeros except a loud window in the middle. */
function pcm(seconds, loud = false) {
  const frames = Math.round(seconds * REALTIME_RATE)
  const buffer = Buffer.alloc(frames * 2)
  for (let frame = 0; frame < frames; frame += 1) {
    const inMiddle = frame > frames * 0.4 && frame < frames * 0.6
    buffer.writeInt16LE(loud && inMiddle ? 12000 : 0, frame * 2)
  }
  return buffer
}

test('fragments cover the whole recording exactly once', () => {
  const source = pcm(60)
  const pieces = splitIntoFragments(source, 25)
  const total = pieces.reduce((sum, piece) => sum + piece.length, 0)
  assert.equal(total, source.length)
  assert.ok(pieces.length >= 2)
  for (const piece of pieces) assert.ok(piece.length > 0)
})

test('a short tail is merged into the previous fragment', () => {
  // Loud up to the last ~30 ms, then silence: the quiet split lands at the very end,
  // leaving a tail below MIN_COMMIT_BYTES that must not become its own commit.
  const frames = Math.round((25 + 0.03) * REALTIME_RATE)
  const source = Buffer.alloc(frames * 2)
  for (let frame = 0; frame < frames; frame += 1) {
    // Silence inside the last search window, so the split lands at the end.
    source.writeInt16LE(frame < frames - 1200 ? 9000 : 0, frame * 2)
  }
  const pieces = splitIntoFragments(source, 25)
  assert.equal(pieces.length, 1)
  assert.equal(pieces[0].length, source.length)
  assert.ok(MIN_COMMIT_BYTES > REALTIME_RATE * 2 * 0.03)
})

test('a recording shorter than one fragment stays one fragment', () => {
  const source = pcm(3)
  const pieces = splitIntoFragments(source, 25)
  assert.equal(pieces.length, 1)
  assert.equal(pieces[0].length, source.length)
})

test('fragment boundaries are even byte offsets', () => {
  for (const piece of splitIntoFragments(pcm(50), 10)) assert.equal(piece.length % 2, 0)
})

test('quietSplitPoint prefers a quiet window and returns an even offset', () => {
  const source = pcm(2, true)
  const from = Math.round(REALTIME_RATE * 2 * 0.1)
  const to = Math.round(REALTIME_RATE * 2 * 0.9)
  const point = quietSplitPoint(source, from, to)
  assert.equal(point % 2, 0)
  assert.ok(point >= from && point <= to)
})

test('quietSplitPoint falls back to the window end when the window does not fit', () => {
  assert.equal(quietSplitPoint(pcm(0.1), 10, 12), 12)
})

test('a WAV round trip produces the expected fragment count', () => {
  const audio = internals.parseWav(wav({ sampleRate: 16000, frames: 16000 * 40 }))
  const pcm24 = internals.toRealtimePcm(audio)
  const pieces = splitIntoFragments(pcm24, 25)
  assert.equal(pieces.length, 2)
})
