/** Build a WAV file in memory for the parser tests. */
export function wav({ sampleRate = 16000, channels = 1, bits = 16, frames = 1600, sample = () => 0, extraChunk = null } = {}) {
  const bytesPerFrame = (bits / 8) * channels
  const dataSize = bytesPerFrame * frames
  const extra = extraChunk ? 8 + extraChunk.length + (extraChunk.length % 2) : 0
  const buffer = Buffer.alloc(12 + 24 + extra + 8 + dataSize)
  buffer.write('RIFF', 0, 'ascii')
  buffer.writeUInt32LE(buffer.length - 8, 4)
  buffer.write('WAVE', 8, 'ascii')
  buffer.write('fmt ', 12, 'ascii')
  buffer.writeUInt32LE(16, 16)
  buffer.writeUInt16LE(1, 20)
  buffer.writeUInt16LE(channels, 22)
  buffer.writeUInt32LE(sampleRate, 24)
  buffer.writeUInt32LE(sampleRate * bytesPerFrame, 28)
  buffer.writeUInt16LE(bytesPerFrame, 32)
  buffer.writeUInt16LE(bits, 34)
  let offset = 36
  if (extraChunk) {
    buffer.write(extraChunk.id, offset, 'ascii')
    buffer.writeUInt32LE(extraChunk.length, offset + 4)
    extraChunk.data.copy(buffer, offset + 8)
    offset += 8 + extraChunk.length + (extraChunk.length % 2)
  }
  buffer.write('data', offset, 'ascii')
  buffer.writeUInt32LE(dataSize, offset + 4)
  offset += 8
  for (let frame = 0; frame < frames; frame += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      const value = Math.max(-32768, Math.min(32767, Math.round(sample(frame, channel))))
      if (bits === 16) buffer.writeInt16LE(value, offset + frame * bytesPerFrame + channel * 2)
    }
  }
  return buffer
}

/** A tone with silence at the edges, so quiet-split logic has something to find. */
export function tone({ seconds = 1, sampleRate = 24000, amplitude = 8000 } = {}) {
  const frames = Math.round(seconds * sampleRate)
  return wav({
    sampleRate,
    frames,
    sample: frame => (frame < frames * 0.1 || frame > frames * 0.9 ? 0 : amplitude * Math.sin((2 * Math.PI * 440 * frame) / sampleRate)),
  })
}
